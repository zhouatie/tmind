import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/core.mjs';
import { writeConfig } from '../src/config.mjs';

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-pool-test-'));
  const configPath = path.join(dir, 'config.json');
  const leasesPath = path.join(dir, 'leases.json');
  return { dir, configPath, leasesPath };
}

function makeMockExec() {
  const localSimctl = JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [
        { udid: 'MBP-IOS-1', name: 'iPhone 16 Pro #1', state: 'Booted', isAvailable: true },
        { udid: 'MBP-IOS-2', name: 'iPhone 16 Pro #2', state: 'Booted', isAvailable: true },
      ],
    },
  });
  const miniSimctl = JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [
        { udid: 'MINI-IOS-1', name: 'iPhone 16 Pro #1', state: 'Booted', isAvailable: true },
        { udid: 'MINI-IOS-2', name: 'iPhone 16 Pro #2', state: 'Shutdown', isAvailable: true },
      ],
    },
  });
  const localAdb = [
    'List of devices attached',
    'emulator-5554          device product:sdk_gphone model:Pixel_6',
    'SONY123                device product:pdx model:Sony_XQ_DE72',
  ].join('\n');
  const miniAdb = [
    'List of devices attached',
    'emulator-5554          device product:sdk_gphone model:Pixel_7',
    'PIXEL999               device product:husky model:Pixel_8_Pro',
  ].join('\n');

  return async (cmd, args) => {
    if (cmd === 'xcrun' && args[0] === 'simctl') {
      return { code: 0, stdout: localSimctl, stderr: '' };
    }
    if (cmd === 'xcrun' && args[0] === 'xctrace') {
      return { code: 0, stdout: '== Devices ==\n== Simulators ==\n', stderr: '' };
    }
    if (cmd === 'adb') {
      return { code: 0, stdout: localAdb, stderr: '' };
    }
    if (cmd === 'emulator') {
      return { code: 0, stdout: '', stderr: '' };
    }
    if (cmd === 'ssh') {
      const batched = [
        '___SIMCTL___',
        miniSimctl,
        '___XCTRACE___',
        '== Devices ==',
        '== Simulators ==',
        '___ADB___',
        miniAdb,
        '___AVD___',
        '___END___',
      ].join('\n');
      return { code: 0, stdout: batched, stderr: '' };
    }
    return { code: 127, stdout: '', stderr: 'not found' };
  };
}

async function runCli(argv, opts) {
  let stdout = '';
  let stderr = '';
  const code = await main(argv, {
    ...opts,
    stdoutWrite: (s) => {
      stdout += s;
    },
    stderrWrite: (s) => {
      stderr += s;
    },
  });
  return { code, stdout, stderr, json: stdout.trim() ? JSON.parse(stdout) : null };
}

test('discovers MBP + Mac mini 8 devices and enforces exclusive leases across concurrent tasks', async () => {
  const { configPath, leasesPath } = makeTempEnv();
  writeConfig(
    {
      hosts: [
        { id: 'local', label: 'MBP', kind: 'local', enabled: true, t3HostId: 'local' },
        {
          id: 'macmini',
          label: 'Mac mini',
          kind: 'ssh',
          sshTarget: 'dev@macmini.local',
          enabled: true,
          t3HostId: 'macmini',
        },
      ],
      accounts: [
        { id: 'qa-1', label: 'QA 1', envNotes: '账号 qa_1', enabled: true },
        { id: 'qa-2', label: 'QA 2', envNotes: '账号 qa_2', enabled: true },
        { id: 'qa-3', label: 'QA 3', envNotes: '账号 qa_3', enabled: true },
        { id: 'qa-4', label: 'QA 4', envNotes: '账号 qa_4', enabled: true },
      ],
    },
    { configPath }
  );

  const baseDeps = {
    configPath,
    leasesPath,
    execCmd: makeMockExec(),
    checkPidAlive: () => true,
  };

  // 1. List shows all 8 devices (4 local + 4 macmini)
  const list1 = await runCli(['list'], baseDeps);
  assert.equal(list1.code, 0);
  assert.equal(list1.json.totalCount, 8);
  assert.equal(list1.json.freeCount, 8);

  // 2. Task A acquires 2 iOS devices automatically -> balanced 1 MBP + 1 Mac mini + isolated accounts
  const acqA = await runCli(
    ['acquire', '--platform', 'ios', '--count', '2', '--owner-pid', '10001', '--owner-label', '支付回归'],
    baseDeps
  );
  assert.equal(acqA.code, 0);
  assert.equal(acqA.json.devices.length, 2);
  const hostsA = new Set(acqA.json.devices.map((d) => d.hostId));
  assert.deepEqual(hostsA, new Set(['local', 'macmini']));
  assert.equal(acqA.json.devices[0].accountId, 'qa-1');
  assert.equal(acqA.json.devices[1].accountId, 'qa-2');

  // 3. Options output marks busy devices as disabled with warning badge
  const optsRes = await runCli(['list', '--format', 'options'], baseDeps);
  assert.equal(optsRes.code, 0);
  const busyOpts = optsRes.json.filter((o) => o.disabled);
  assert.equal(busyOpts.length, 2);
  assert.ok(busyOpts.every((o) => o.badge.includes('占用中 · 支付回归')));

  // 4. Task B requesting the same device fails atomically
  const conflictB = await runCli(
    ['acquire', '--devices', acqA.json.devices[0].key, '--owner-pid', '10002', '--owner-label', '首页冒烟'],
    baseDeps
  );
  assert.equal(conflictB.code, 1);
  assert.equal(conflictB.json.ok, false);
  assert.match(conflictB.json.error, /已被占用/);

  // 5. Task B auto-acquiring 2 iOS devices gets ONLY the remaining 2 free iOS devices & qa-3/qa-4
  const acqB = await runCli(
    ['acquire', '--platform', 'ios', '--count', '2', '--owner-pid', '10002', '--owner-label', '首页冒烟'],
    baseDeps
  );
  assert.equal(acqB.code, 0);
  assert.equal(acqB.json.devices.length, 2);
  const keysA = new Set(acqA.json.devices.map((d) => d.key));
  for (const d of acqB.json.devices) {
    assert.ok(!keysA.has(d.key), `unexpected overlap on ${d.key}`);
  }
  assert.equal(acqB.json.devices[0].accountId, 'qa-3');
  assert.equal(acqB.json.devices[1].accountId, 'qa-4');

  // 6. Task C requesting iOS auto-acquire when all 4 iOS simulators are busy fails cleanly
  const acqC = await runCli(
    ['acquire', '--platform', 'ios', '--count', '1', '--owner-pid', '10003'],
    baseDeps
  );
  assert.equal(acqC.code, 1);

  // 7. Auto-acquire android excludes physical devices by default (picks 2 emulators: 1 local + 1 macmini)
  const acqAnd = await runCli(
    ['acquire', '--platform', 'android', '--count', '4', '--owner-pid', '10004'],
    baseDeps
  );
  assert.equal(acqAnd.code, 0);
  assert.equal(acqAnd.json.devices.length, 2);
  assert.ok(acqAnd.json.devices.every((d) => !d.physical));

  // 8. Releasing Task A frees its 2 devices immediately
  const relA = await runCli(['release', '--lease', acqA.json.leaseId], baseDeps);
  assert.equal(relA.code, 0);
  assert.equal(relA.json.released, true);

  // 9. Dead PID garbage collection automatically frees Task B when PID 10002 dies
  const listAfterCrash = await runCli(['list'], {
    ...baseDeps,
    checkPidAlive: (pid) => pid !== 10002,
  });
  assert.equal(listAfterCrash.code, 0);
  // Only Task Android (2 devices) remains busy; all 4 iOS devices are free again!
  assert.equal(listAfterCrash.json.busyCount, 2);
  assert.equal(listAfterCrash.json.freeCount, 6);
});

test('config form read-form and write-form roundtrips remote hosts and accounts', async () => {
  const { configPath, leasesPath } = makeTempEnv();
  const baseDeps = { configPath, leasesPath };

  const writeRes = await runCli(['config', 'write-form', '--stdin'], {
    ...baseDeps,
    stdinText: JSON.stringify({
      localLabel: 'MBP 16',
      remoteHosts: 'macmini | dev@macmini.local | Mac mini M4',
      accounts: 'qa-1 | 测试账号 qa1\nqa-2 | 测试账号 qa2',
      allowPhysicalInAuto: true,
    }),
  });
  assert.equal(writeRes.code, 0);
  assert.equal(writeRes.json.config.hosts.length, 2);
  assert.equal(writeRes.json.config.hosts[1].sshTarget, 'dev@macmini.local');
  assert.equal(writeRes.json.config.accounts.length, 2);
  assert.equal(writeRes.json.config.allowPhysicalInAuto, true);

  const readRes = await runCli(['config', 'read-form', '--schema'], {
    ...baseDeps,
    skipDiscoveryInConfigForm: true,
  });
  assert.equal(readRes.code, 0);
  assert.equal(readRes.json.values.localLabel, 'MBP 16');
  assert.match(readRes.json.values.remoteHosts, /macmini \| dev@macmini\.local \| Mac mini M4/);
  assert.equal(readRes.json.params.length, 7);
});

test('per-device enabled/paused/disabled status, alias, allowlist mode, and config table roundtrip', async () => {
  const { configPath, leasesPath } = makeTempEnv();
  writeConfig(
    {
      hosts: [
        { id: 'local', label: 'MBP', kind: 'local', enabled: true, t3HostId: 'local' },
        {
          id: 'macmini',
          label: 'Mac mini',
          kind: 'ssh',
          sshTarget: 'dev@macmini.local',
          enabled: true,
          t3HostId: 'macmini',
        },
      ],
    },
    { configPath }
  );

  const baseDeps = {
    configPath,
    leasesPath,
    execCmd: makeMockExec(),
    checkPidAlive: () => true,
  };

  // 1. Mark one iOS simulator paused (with reason) and one disabled (hidden)
  const pauseRes = await runCli(
    ['pause', 'local/MBP-IOS-1', '--reason', '真机借出调试'],
    baseDeps
  );
  assert.equal(pauseRes.code, 0);
  const disableRes = await runCli(['disable', 'local/MBP-IOS-2'], baseDeps);
  assert.equal(disableRes.code, 0);
  const enableAliasRes = await runCli(
    ['enable', 'macmini/MINI-IOS-1', '--alias', 'Mini主力iOS'],
    baseDeps
  );
  assert.equal(enableAliasRes.code, 0);

  // 2. List hides disabled device, shows paused device with disabled:true + badge, uses alias
  const optsRes = await runCli(['list', '--platform', 'ios', '--format', 'options'], baseDeps);
  assert.equal(optsRes.code, 0);
  const byVal = Object.fromEntries(optsRes.json.map((o) => [o.value, o]));
  assert.equal(byVal['local/MBP-IOS-2'], undefined); // hidden!
  assert.equal(byVal['local/MBP-IOS-1'].disabled, true);
  assert.match(byVal['local/MBP-IOS-1'].badge, /暂不可用 · 真机借出调试/);
  assert.match(byVal['macmini/MINI-IOS-1'].label, /^Mini主力iOS/);

  // 3. Manual acquire on paused device is rejected cleanly
  const manualPaused = await runCli(['acquire', '--devices', 'local/MBP-IOS-1'], baseDeps);
  assert.equal(manualPaused.code, 1);
  assert.match(manualPaused.json.error, /暂不可用/);

  // 4. Auto acquire skips paused and disabled devices
  const autoRes = await runCli(['acquire', '--platform', 'ios', '--count', '4'], baseDeps);
  assert.equal(autoRes.code, 0);
  assert.deepEqual(
    autoRes.json.devices.map((d) => d.key).sort(),
    ['macmini/MINI-IOS-1', 'macmini/MINI-IOS-2']
  );

  // 5. Config read-form --schema includes live 3-level tree devices table & write-form supports allowlist mode
  const formRes = await runCli(['config', 'read-form', '--schema'], baseDeps);
  assert.equal(formRes.code, 0);
  const devTableField = formRes.json.params.find((p) => p.key === 'devices');
  assert.ok(devTableField && devTableField.type === 'table');
  assert.equal(devTableField.treeCheckColumn, 'enabled');
  assert.equal(devTableField.rows.length, 8);
  assert.deepEqual(devTableField.rows[0].groupPath, ['MBP (local)', 'iOS']);
  assert.equal(formRes.json.values.devices['local/MBP-IOS-1'].enabled, true);
  assert.equal(formRes.json.values.devices['local/MBP-IOS-1'].paused, true);
  assert.equal(formRes.json.values.devices['local/MBP-IOS-2'].enabled, false);

  const saveAllowlist = await runCli(['config', 'write-form', '--stdin'], {
    ...baseDeps,
    stdinText: JSON.stringify({
      defaultDevicePolicy: 'allowlist',
      devices: {
        'local/MBP-IOS-1': { enabled: true, paused: false, alias: 'MBP #1', reason: '' },
        'macmini/MINI-IOS-1': { enabled: true, paused: true, alias: 'Mini #1', reason: '维护中' },
        'macmini/MINI-IOS-2': { enabled: false, paused: false, alias: '', reason: '' },
      },
    }),
  });
  assert.equal(saveAllowlist.code, 0);

  // In allowlist mode, ONLY explicitly enabled/paused devices appear, with 2-level groupPath!
  const allowListRes = await runCli(['list', '--format', 'options'], baseDeps);
  assert.equal(allowListRes.code, 0);
  assert.equal(allowListRes.json.length, 2);
  assert.deepEqual(allowListRes.json[0].groupPath, ['MBP (local)', 'iOS']);
  assert.deepEqual(
    allowListRes.json.map((o) => o.value).sort(),
    ['local/MBP-IOS-1', 'macmini/MINI-IOS-1']
  );
});

test('detects external agent-device live claims on local & SSH hosts and auto-skips occupied devices', async () => {
  const { configPath, leasesPath } = makeTempEnv();
  writeConfig(
    {
      hosts: [
        { id: 'local', label: 'MBP', kind: 'local', enabled: true, t3HostId: 'local' },
        {
          id: 'macmini',
          label: 'Mac mini',
          kind: 'ssh',
          sshTarget: 'dev@macmini.local',
          enabled: true,
          t3HostId: 'macmini',
        },
      ],
    },
    { configPath }
  );

  const baseExec = makeMockExec();
  const execWithClaims = async (cmd, args) => {
    if (cmd === 'raven' && args[0] === 'device' && args[1] === 'device' && args[2] === 'status') {
      return {
        code: 0,
        stdout: JSON.stringify({
          success: true,
          data: {
            claims: [
              {
                classification: 'live',
                device: { id: 'MBP-IOS-1', name: 'iPhone 16 Pro #1', platform: 'ios' },
                owner: { session: 't3-local-live', workspace: '/work/demo-app', pid: 4321 },
              },
            ],
          },
        }),
        stderr: '',
      };
    }
    if (cmd === 'ssh') {
      const baseRes = await baseExec(cmd, args);
      const miniClaims = JSON.stringify({
        success: true,
        data: {
          claims: [
            {
              classification: 'live',
              device: { id: 'PIXEL999', name: 'Pixel 8 Pro', platform: 'android' },
              owner: { session: 't3-mini-busy', workspace: '/work/note-pub', pid: 39164 },
            },
          ],
        },
      });
      return {
        ...baseRes,
        stdout: baseRes.stdout.replace('___END___', `___CLAIMS___\n${miniClaims}\n___END___`),
      };
    }
    return baseExec(cmd, args);
  };

  const baseDeps = {
    configPath,
    leasesPath,
    execCmd: execWithClaims,
    checkPidAlive: () => true,
  };

  // 1. list marks both externally claimed devices as busy with session label
  const listRes = await runCli(['list'], baseDeps);
  assert.equal(listRes.code, 0);
  const mbp1 = listRes.json.devices.find((d) => d.key === 'local/MBP-IOS-1');
  const miniPix = listRes.json.devices.find((d) => d.key === 'macmini/PIXEL999');
  assert.equal(mbp1.busy, true);
  assert.equal(mbp1.externalBusy, true);
  assert.match(mbp1.ownerLabel, /t3-local-live/);
  assert.equal(miniPix.busy, true);
  assert.equal(miniPix.externalBusy, true);
  assert.match(miniPix.ownerLabel, /t3-mini-busy/);
  assert.equal(listRes.json.busyCount, 2);
  assert.equal(listRes.json.freeCount, 6);

  // 2. auto-acquire automatically skips externally occupied devices and leases remaining free ones
  const acqIos = await runCli(['acquire', '--platform', 'ios', '--count', '4', '--allow-partial'], baseDeps);
  assert.equal(acqIos.code, 0);
  assert.equal(acqIos.json.devices.length, 3);
  assert.equal(acqIos.json.devices.some((d) => d.key === 'local/MBP-IOS-1'), false);

  const acqAnd = await runCli(
    ['acquire', '--platform', 'android', '--count', '4', '--allow-physical', '--allow-partial'],
    baseDeps
  );
  assert.equal(acqAnd.code, 0);
  assert.equal(acqAnd.json.devices.length, 3);
  assert.equal(acqAnd.json.devices.some((d) => d.key === 'macmini/PIXEL999'), false);

  // 3. manual acquire on externally occupied device fails cleanly with conflict message
  const manualConflict = await runCli(['acquire', '--devices', 'macmini/PIXEL999'], baseDeps);
  assert.equal(manualConflict.code, 1);
  assert.match(manualConflict.json.error, /已被占用.*t3-mini-busy/);
});

test('auto accountMode allocates isolated accounts for single-device leases and avoids collisions across concurrent single-device tasks', async () => {
  const { configPath, leasesPath } = makeTempEnv();
  writeConfig(
    {
      hosts: [
        { id: 'local', label: 'MBP', kind: 'local', enabled: true, t3HostId: 'local' },
      ],
      accounts: [
        { id: 'cm-1', label: 'cm-1', envNotes: '云音乐账号 1', enabled: true },
        { id: 'cm-2', label: 'cm-2', envNotes: '云音乐账号 2', enabled: true },
      ],
    },
    { configPath }
  );

  const baseDeps = {
    configPath,
    leasesPath,
    execCmd: makeMockExec(),
    checkPidAlive: () => true,
  };

  // 1. First single-device auto acquire gets cm-1
  const acq1 = await runCli(
    ['acquire', '--platform', 'ios', '--count', '1', '--owner-pid', '20001'],
    baseDeps
  );
  assert.equal(acq1.code, 0);
  assert.equal(acq1.json.lease.accountMode, 'isolated');
  assert.equal(acq1.json.devices[0].accountId, 'cm-1');
  assert.equal(acq1.json.devices[0].accountEnvNotes, '云音乐账号 1');

  // 2. Second concurrent single-device auto acquire gets cm-2 (not colliding with cm-1)
  const acq2 = await runCli(
    ['acquire', '--platform', 'ios', '--count', '1', '--owner-pid', '20002'],
    baseDeps
  );
  assert.equal(acq2.code, 0);
  assert.equal(acq2.json.lease.accountMode, 'isolated');
  assert.equal(acq2.json.devices[0].accountId, 'cm-2');
  assert.equal(acq2.json.devices[0].accountEnvNotes, '云音乐账号 2');

  // 3. Third concurrent single-device auto acquire falls back to shared when account pool is exhausted
  const acq3 = await runCli(
    ['acquire', '--platform', 'android', '--count', '1', '--owner-pid', '20003'],
    baseDeps
  );
  assert.equal(acq3.code, 0);
  assert.equal(acq3.json.lease.accountMode, 'shared');
  assert.equal(acq3.json.devices[0].accountId, undefined);

  // 4. Releasing acq1 frees cm-1; explicit shared mode skips account allocation even with free accounts
  await runCli(['release', '--lease', acq1.json.leaseId], baseDeps);
  const acqShared = await runCli(
    ['acquire', '--platform', 'ios', '--count', '1', '--account-mode', 'shared', '--owner-pid', '20004'],
    baseDeps
  );
  assert.equal(acqShared.code, 0);
  assert.equal(acqShared.json.lease.accountMode, 'shared');
  assert.equal(acqShared.json.devices[0].accountId, undefined);
});

test('accountPolicy distinguishes reuse-first (auto) vs strict (isolated), supports structured credentials and deviceKey affinity', async () => {
  const { configPath, leasesPath } = makeTempEnv();

  writeConfig(
    {
      hosts: [{ id: 'local', label: 'MBP', kind: 'local', enabled: true, t3HostId: 'local' }],
      accounts: [
        {
          id: 'acc-1',
          label: 'Acc 1',
          envNotes: '账号 1',
          username: '13800000001',
          password: 'secret',
          loginType: 'phone',
          env: 'music',
          deviceKey: 'local/MBP-IOS-2',
          enabled: true,
        },
        {
          id: 'acc-2',
          label: 'Acc 2',
          envNotes: '账号 2',
          username: '13800000002',
          password: 'secret',
          enabled: true,
        },
      ],
    },
    { configPath }
  );

  const baseDeps = {
    configPath,
    leasesPath,
    execCmd: makeMockExec(),
    checkPidAlive: () => true,
  };

  // Auto mode -> reuse-first policy + deviceKey affinity assigns acc-1 to MBP-IOS-2
  const acqAuto = await runCli(
    ['acquire', '--platform', 'ios', '--count', '2', '--account-mode', 'auto', '--owner-pid', '30001'],
    baseDeps
  );
  assert.equal(acqAuto.code, 0);
  assert.equal(acqAuto.json.lease.accountPolicy, 'reuse-first');
  const dev1 = acqAuto.json.devices.find((d) => d.deviceId === 'MBP-IOS-1');
  const dev2 = acqAuto.json.devices.find((d) => d.deviceId === 'MBP-IOS-2');
  assert.equal(dev2.accountId, 'acc-1');
  assert.equal(dev2.accountUsername, '13800000001');
  assert.equal(dev2.accountPolicy, 'reuse-first');
  assert.equal(dev1.accountId, 'acc-2');
  assert.equal(dev1.accountPolicy, 'reuse-first');

  await runCli(['release', '--lease', acqAuto.json.leaseId], baseDeps);

  // Explicit isolated mode -> strict policy
  const acqStrict = await runCli(
    ['acquire', '--platform', 'ios', '--count', '1', '--account-mode', 'isolated', '--owner-pid', '30002'],
    baseDeps
  );
  assert.equal(acqStrict.code, 0);
  assert.equal(acqStrict.json.lease.accountPolicy, 'strict');
  assert.equal(acqStrict.json.devices[0].accountPolicy, 'strict');
});

test('force-release cleans external agent-device claims (with --external-only preserving local lease) and acquire surfaces busyDevices details', async () => {
  const { configPath, leasesPath } = makeTempEnv();
  writeConfig(
    {
      hosts: [
        {
          id: 'macmini',
          label: 'Mac mini',
          kind: 'ssh',
          enabled: true,
          t3HostId: 'host-mini',
          sshTarget: 'macmini',
        },
      ],
    },
    { configPath }
  );

  let miniStillClaimed = true;
  const releasedScripts = [];

  const execWithClaims = async (cmd, args) => {
    if (cmd === 'ssh') {
      const remoteCmd = args[args.length - 1] || '';
      if (remoteCmd.includes('___CLOSE___')) {
        releasedScripts.push(remoteCmd);
        miniStillClaimed = false;
        return {
          code: 0,
          stdout: [
            '___CLOSE___',
            '{"success":true}',
            '___STALE___',
            '{"success":true,"data":{"released":[]}}',
            '___STATUS_BEFORE_RESTART___',
            '{"success":true,"data":{"claims":[]}}',
            '___STATUS___',
            '{"success":true,"data":{"claims":[]}}',
            '___END___',
          ].join('\n'),
          stderr: '',
        };
      }
      const claimsPayload = miniStillClaimed
        ? {
            success: true,
            data: {
              claims: [
                {
                  classification: 'live',
                  device: { id: 'MINI-IOS-1', name: 'iPhone 17', platform: 'ios' },
                  owner: {
                    session: 't3-stale-session-1',
                    workspace: '/work/note-pub',
                    stateDir: '/Users/demo/.t3/device/hosts/h1',
                    pid: 39164,
                  },
                },
              ],
            },
          }
        : { success: true, data: { claims: [] } };
      return {
        code: 0,
        stdout: [
          '___SIMCTL___',
          JSON.stringify({
            devices: {
              'com.apple.CoreSimulator.SimRuntime.iOS-18-6': [
                {
                  udid: 'MINI-IOS-1',
                  name: 'iPhone 17',
                  state: 'Booted',
                  isAvailable: true,
                },
              ],
            },
          }),
          '___XCTRACE___',
          '___ADB___',
          '___AVD___',
          '___CLAIMS___',
          JSON.stringify(claimsPayload),
          '___END___',
        ].join('\n'),
        stderr: '',
      };
    }
    return { code: 0, stdout: '', stderr: '' };
  };

  const baseDeps = {
    configPath,
    leasesPath,
    execCmd: execWithClaims,
    checkPidAlive: () => true,
  };

  // 1. list exposes full external claim metadata (stateDir, pid, workspace)
  const listRes = await runCli(['list'], baseDeps);
  assert.equal(listRes.code, 0);
  const dev = listRes.json.devices[0];
  assert.equal(dev.externalBusy, true);
  assert.equal(dev.externalStateDir, '/Users/demo/.t3/device/hosts/h1');
  assert.equal(dev.externalPid, 39164);
  assert.equal(dev.externalWorkspace, '/work/note-pub');

  // 2. auto-acquire when all devices are externally busy reports busyDevices + recovery hint
  const acqFail = await runCli(['acquire', '--platform', 'ios', '--count', '1'], baseDeps);
  assert.equal(acqFail.code, 1);
  assert.equal(acqFail.json.busyDevices.length, 1);
  assert.equal(acqFail.json.busyDevices[0].externalSession, 't3-stale-session-1');
  assert.match(acqFail.json.error, /Mac mini\/iPhone 17/);
  assert.match(acqFail.json.error, /force-release/);

  // 3. force-release --external-only closes remote session with stateDir + session (without --shutdown)
  const frRes = await runCli(
    ['force-release', '--device', 'macmini/MINI-IOS-1', '--external-only'],
    baseDeps
  );
  assert.equal(frRes.code, 0);
  assert.equal(frRes.json.ok, true);
  assert.equal(frRes.json.externalRelease.released, true);
  assert.equal(frRes.json.externalRelease.method, 'session-close');
  assert.equal(releasedScripts.length, 1);
  assert.match(releasedScripts[0], /--state-dir .*\/Users\/demo\/\.t3\/device\/hosts\/h1/);
  assert.match(releasedScripts[0], /--session .*t3-stale-session-1/);
  assert.equal(releasedScripts[0].includes('--shutdown'), false);

  // 4. Subsequent acquire succeeds cleanly
  const acqOk = await runCli(
    ['acquire', '--platform', 'ios', '--count', '1', '--owner-pid', '40001'],
    baseDeps
  );
  assert.equal(acqOk.code, 0);
  assert.equal(acqOk.json.devices[0].key, 'macmini/MINI-IOS-1');
});
