import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EXIT_CODES,
  formatMarkdownSummary,
  formatTextSummary,
  generateCandidateReleaseDates,
  parseArgs,
  renderPackagesHtml,
  runFetchPackages,
  selectBestPackerRecord,
} from '../src/core.mjs';

test('parseArgs parses defaults, subcommands, flags, and rejects invalid input', () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.platform, 'both');
  assert.equal(defaults.arch, 'x32x64');
  assert.equal(defaults.format, 'json');
  assert.equal(defaults.weeksBack, 8);
  assert.equal(defaults.html, false);
  assert.equal(defaults.open, false);

  const parsed = parseArgs([
    'latest',
    '--platform',
    'android',
    '--issue',
    'https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-3966895',
    '--arch',
    'x64',
    '--weeks-back',
    '4',
    '--format',
    'markdown',
    '--html',
    '--open',
  ]);
  assert.equal(parsed.platform, 'android');
  assert.equal(parsed.issueKey, 'OMMUSIC-3966895');
  assert.equal(parsed.arch, 'x64');
  assert.equal(parsed.weeksBack, 4);
  assert.equal(parsed.format, 'markdown');
  assert.equal(parsed.html, true);
  assert.equal(parsed.htmlPath, undefined);
  assert.equal(parsed.open, true);

  const withHtmlPath = parseArgs(['--html', '/tmp/qr.html', '--release-date', '20261207']);
  assert.equal(withHtmlPath.html, true);
  assert.equal(withHtmlPath.htmlPath, '/tmp/qr.html');
  assert.equal(withHtmlPath.releaseDate, '20261207');

  assert.throws(() => parseArgs(['--platform', 'harmony']), /--platform/);
  assert.throws(() => parseArgs(['--release-date', '2026-12-07']), /YYYYMMDD/);
  assert.throws(() => parseArgs(['--arch', 'arm']), /--arch/);
  assert.throws(() => parseArgs(['--format', 'xml']), /--format/);
  assert.throws(() => parseArgs(['--weeks-back', '0']), /--weeks-back/);
});

test('generateCandidateReleaseDates starts at next Monday to catch weekend pre-cut branches', () => {
  // Sunday 2026-12-06 -> this Monday is 2026-11-30, next Monday is 2026-12-07
  const sundayDates = generateCandidateReleaseDates(new Date(2026, 11, 6), 3);
  assert.deepEqual(sundayDates, ['20261207', '20261130', '20261123', '20261116']);

  // Tuesday 2026-12-08 -> this Monday is 2026-12-07, next Monday is 2026-12-14
  const tuesdayDates = generateCandidateReleaseDates(new Date(2026, 11, 8), 2);
  assert.deepEqual(tuesdayDates, ['20261214', '20261207', '20261130']);
});

test('selectBestPackerRecord filters invalid records and respects platform/arch/template rules', () => {
  const androidRecords = [
    {
      templateName: 'Android测试包',
      result: 'success',
      offline: true,
      createdAt: 400,
      qrUrlX32X64: 'https://cdn/offline.png',
    },
    {
      templateName: '勿用自动化测试Release',
      result: 'success',
      offline: false,
      createdAt: 350,
      qrUrlX32X64: 'https://cdn/ignore.png',
    },
    {
      templateName: 'Android发布包(Release)',
      result: 'success',
      offline: false,
      createdAt: 300,
      appVer: '9.6.42',
      qrUrlX32X64: 'https://cdn/release.png',
    },
    {
      templateName: 'Android测试包',
      result: 'success',
      offline: false,
      createdAt: 250,
      appVer: '9.6.42',
      buildVer: '261207090029',
      gitBranch: 'release-20261207',
      apkSizeX32X64: '270607609',
      apkSizeX64: '168305469',
      qrUrlX32X64: 'https://cdn/x32x64-qr.png',
      hzAppUrlX32X64: 'http://st.qa.igame.163.com/pkg/x32x64',
      downloadUrlX32X64: 'https://cdn/x32x64.apk',
      qrUrlX64: 'https://cdn/x64-qr.png',
      hzAppUrlX64: 'http://st.qa.igame.163.com/pkg/x64',
      downloadUrlX64: 'https://cdn/x64.apk',
    },
  ];

  const pickedDefault = selectBestPackerRecord(androidRecords, 'android');
  assert.equal(pickedDefault.templateName, 'Android测试包');
  assert.equal(pickedDefault.isTestTemplate, true);
  assert.equal(pickedDefault.arch, 'x32x64');
  assert.equal(pickedDefault.qrUrl, 'https://cdn/x32x64-qr.png');
  assert.equal(pickedDefault.downloadUrl, 'https://cdn/x32x64.apk');
  assert.equal(pickedDefault.apkSizeHuman, '258.1 MB');

  const pickedX64 = selectBestPackerRecord(androidRecords, 'android', { arch: 'x64' });
  assert.equal(pickedX64.arch, 'x64');
  assert.equal(pickedX64.qrUrl, 'https://cdn/x64-qr.png');
  assert.equal(pickedX64.downloadUrl, 'https://cdn/x64.apk');

  const pickedRelease = selectBestPackerRecord(androidRecords, 'android', { template: 'Release' });
  assert.equal(pickedRelease.qrUrl, 'https://cdn/ignore.png');

  const iosPick = selectBestPackerRecord(
    [
      {
        templateName: '模拟器包',
        result: 'success',
        offline: false,
        createdAt: 500,
        qrUrl: 'https://cdn/sim.png',
      },
      {
        templateName: 'iOS企业内测',
        result: 'success',
        offline: false,
        createdAt: 300,
        qrUrl: 'https://cdn/ent.png',
      },
      {
        templateName: 'iOS_测试包_new1',
        result: 'success',
        offline: false,
        createdAt: 250,
        appVer: '9.6.40',
        buildVer: '100.261207090024',
        gitBranch: 'release/20261207',
        qrUrl: 'https://cdn/ios-qr.png',
        hzAppUrl: 'http://st.qa.igame.163.com/pkg/ios',
        downloadUrl: 'https://cdn/ios.ipa',
      },
    ],
    'ios'
  );
  assert.equal(iosPick.templateName, 'iOS_测试包_new1');
  assert.equal(iosPick.qrUrl, 'https://cdn/ios-qr.png');
});

test('runFetchPackages probes latest release branches and prefers test template over release-only week', async () => {
  const logs = [];
  const deps = {
    now: () => new Date(2026, 11, 8),
    log: (line) => logs.push(line),
    callMws: async (service, method, payload) => {
      assert.equal(service, 'overmind');
      assert.equal(method, 'list-packer-record');
      const { appName, branchName } = payload.params;
      if (appName === 'CloudMusicAndroid' && branchName === 'release-20261214') {
        // Only Release build exists so far -> should prefer release-20261207 which has Android测试包
        return {
          code: 200,
          result: [
            {
              templateName: 'Android发布包(Release)',
              result: 'success',
              offline: false,
              createdAt: 2000,
              appVer: '9.6.44',
              gitBranch: 'release-20261214',
              qrUrlX32X64: 'https://cdn/release-only.png',
            },
          ],
        };
      }
      if (appName === 'CloudMusicAndroid' && branchName === 'release-20261207') {
        return {
          code: 200,
          result: [
            {
              templateName: 'Android测试包',
              result: 'success',
              offline: false,
              createdAt: 1500,
              appVer: '9.6.42',
              buildVer: '261207090029',
              gitBranch: 'release-20261207',
              qrUrlX32X64: 'https://cdn/android-qr.png',
              hzAppUrlX32X64: 'http://st.qa.igame.163.com/pkg/android',
              downloadUrlX32X64: 'https://cdn/android.apk',
            },
          ],
        };
      }
      if (appName === 'CloudMusiciPhone' && branchName === 'release/20261207') {
        return {
          code: 200,
          result: [
            {
              templateName: 'iOS_测试包_new1',
              result: 'success',
              offline: false,
              createdAt: 1500,
              appVer: '9.6.40',
              buildVer: '100.261207090024',
              gitBranch: 'release/20261207',
              qrUrl: 'https://cdn/ios-qr.png',
              hzAppUrl: 'http://st.qa.igame.163.com/pkg/ios',
              downloadUrl: 'https://cdn/ios.ipa',
            },
          ],
        };
      }
      return { code: 200, result: [] };
    },
  };

  const { exitCode, result } = await runFetchPackages(parseArgs([]), deps);
  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(result.ok, true);
  assert.equal(result.summary, 'Android 9.6.42 / iOS 9.6.40');
  assert.equal(result.android.branch, 'release-20261207');
  assert.equal(result.android.qrUrl, 'https://cdn/android-qr.png');
  assert.equal(result.ios.branch, 'release/20261207');
  assert.equal(result.ios.qrUrl, 'https://cdn/ios-qr.png');
  assert.equal(result.url, 'http://st.qa.igame.163.com/pkg/android');

  const logText = logs.join('\n');
  assert.ok(logText.includes('![Android 9.6.42 release-20261207](https://cdn/android-qr.png)'));
  assert.ok(logText.includes('![iOS 9.6.40 release/20261207](https://cdn/ios-qr.png)'));

  const md = formatMarkdownSummary(result);
  assert.ok(md.includes('[APK 下载](https://cdn/android.apk)'));
  assert.ok(md.includes('[IPA 下载](https://cdn/ios.ipa)'));

  const html = renderPackagesHtml(result);
  assert.ok(html.includes('https://cdn/android-qr.png'));
  assert.ok(html.includes('https://cdn/ios-qr.png'));
  assert.ok(html.includes('下载 APK'));
  assert.ok(html.includes('下载 IPA'));
});

test('runFetchPackages resolves issue client branches and falls back for unchanged platform', async () => {
  const opened = [];
  let writtenHtml = '';
  const deps = {
    now: () => new Date(2026, 11, 8),
    execGit: async () => 'feat/OMMUSIC-3966895\n',
    writeHtml: async (content) => {
      writtenHtml = content;
      return '/tmp/music-test-pkg-test.html';
    },
    openUrl: async (url) => opened.push(url),
    callMws: async (service, method, payload) => {
      if (method === 'issue-get-issue-detail') {
        return {
          code: 200,
          result: {
            fields: [
              { name: '标题', value: '【大前端-前端发布】测试需求' },
              { name: '关联父需求', value: 'OMMUSIC-3953947' },
            ],
          },
        };
      }
      if (method === 'issue-list-children') {
        return {
          code: 200,
          result: {
            children: [
              { key: 'OMMUSIC-AND-1', title: '【Android发布】测试需求' },
              { key: 'OMMUSIC-IOS-1', title: '【iOS发布】测试需求' },
            ],
          },
        };
      }
      if (method === 'devchange-get-dev-change') {
        if (payload.json.entityId === 'OMMUSIC-AND-1') {
          return {
            code: 200,
            result: {
              branchDtos: [
                {
                  applicationName: 'CloudMusicAndroid',
                  branchName: 'feat/android-custom$$101',
                },
              ],
            },
          };
        }
        return { code: 200, result: { branchDtos: [] } };
      }
      if (method === 'issue-listmobiletriplecr') {
        return { code: 200, result: [] };
      }
      if (method === 'list-packer-record') {
        if (payload.params.branchName === 'feat/android-custom') {
          return {
            code: 200,
            result: [
              {
                templateName: 'Android测试包',
                result: 'success',
                offline: false,
                createdAt: 1000,
                appVer: '9.6.43',
                gitBranch: 'feat/android-custom',
                qrUrlX32X64: 'https://cdn/feat-android-qr.png',
                hzAppUrlX32X64: 'http://st.qa.igame.163.com/pkg/feat-android',
                downloadUrlX32X64: 'https://cdn/feat-android.apk',
              },
            ],
          };
        }
        if (payload.params.branchName === 'release/20261207') {
          return {
            code: 200,
            result: [
              {
                templateName: 'iOS_测试包_new1',
                result: 'success',
                offline: false,
                createdAt: 1000,
                appVer: '9.6.40',
                gitBranch: 'release/20261207',
                qrUrl: 'https://cdn/release-ios-qr.png',
                hzAppUrl: 'http://st.qa.igame.163.com/pkg/release-ios',
                downloadUrl: 'https://cdn/release-ios.ipa',
              },
            ],
          };
        }
        return { code: 200, result: [] };
      }
      throw new Error(`Unexpected call: ${service} ${method}`);
    },
  };

  const { exitCode, result } = await runFetchPackages(
    parseArgs(['--from-git', '--open']),
    deps
  );

  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(result.issueKey, 'OMMUSIC-3966895');
  assert.equal(result.noClientChanges, false);
  assert.equal(result.android.branch, 'feat/android-custom');
  assert.equal(result.android.branchSource, 'issue-branch');
  assert.equal(result.ios.branch, 'release/20261207');
  assert.equal(result.ios.branchSource, 'latest-release');
  assert.equal(result.htmlFile, '/tmp/music-test-pkg-test.html');
  assert.deepEqual(opened, ['file:///tmp/music-test-pkg-test.html']);
  assert.ok(writtenHtml.includes('feat/android-custom'));
});

test('runFetchPackages returns NOT_FOUND when no package exists', async () => {
  const deps = {
    now: () => new Date(2026, 11, 8),
    callMws: async () => ({ code: 200, result: [] }),
  };

  const { exitCode, result } = await runFetchPackages(
    parseArgs(['--platform', 'android', '--branch', 'release-nonexistent', '--no-fallback']),
    deps
  );

  assert.equal(exitCode, EXIT_CODES.NOT_FOUND);
  assert.equal(result.ok, false);
  assert.ok(result.error);
  assert.ok(formatTextSummary(result).includes('未找到可用测试包'));
});
