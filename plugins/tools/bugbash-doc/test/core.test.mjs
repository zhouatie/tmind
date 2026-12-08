import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_DEV_RECORDS_FOLDER_ID,
  EXIT_CODES,
  PopoAuthError,
  REQUIRED_CHAPTERS,
  buildBugbashHtml,
  cleanRequirementTitle,
  parseArgs,
  runCreateBugbash,
  selectBestPackerRecord,
  stripTagIds,
  unwrapPopoResponse,
  verifyBugbashHtml,
} from '../src/core.mjs';

function wrapPopo(data) {
  return {
    ok: true,
    code: 'FABRIC_OK',
    data: {
      code: 'FABRIC_OK',
      data: {
        status: 1,
        message: '成功',
        data,
      },
    },
  };
}

test('parseArgs parses create subcommand, URL issue, and flags', () => {
  const opts = parseArgs([
    'create',
    '--issue',
    'https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-3966895',
    '--date',
    '2026-12-08',
    '--new',
    '--dry-run',
  ]);
  assert.equal(opts.issueKey, 'OMMUSIC-3966895');
  assert.equal(
    opts.overmindUrl,
    'https://music-overmind.hz.netease.com/1/requirement/issues/OMMUSIC-3966895'
  );
  assert.equal(opts.bugbashDate, '2026-12-08');
  assert.equal(opts.onExists, 'new');
  assert.equal(opts.dryRun, true);
  assert.equal(opts.rootFolderId, DEFAULT_DEV_RECORDS_FOLDER_ID);

  assert.throws(() => parseArgs(['--on-exists', 'invalid']), /--on-exists/);
  assert.throws(() => parseArgs(['--release-date', '2026-12-01']), /YYYYMMDD/);
});

test('cleanRequirementTitle strips leading team routing prefixes only', () => {
  assert.equal(
    cleanRequirementTitle('【基础社区-大前端-前端发布】【年报】笔记发布相关需求'),
    '【年报】笔记发布相关需求'
  );
  assert.equal(cleanRequirementTitle('歌单页改版'), '歌单页改版');
});

test('stripTagIds removes synthetic id attributes while preserving list-id', () => {
  const raw =
    '<doc id="root1"><h2 id="h1">测试准备</h2><doc-li id="li1" list-id="exp1" list-type="unordered">item</doc-li></doc>';
  const cleaned = stripTagIds(raw);
  assert.equal(
    cleaned,
    '<h2>测试准备</h2><doc-li list-id="exp1" list-type="unordered">item</doc-li>'
  );
});

test('buildBugbashHtml keeps URL ampersands unescaped and places <img> at top level', () => {
  const html = buildBugbashHtml(
    {
      requirement_name: 'A & B <测试>',
      iteration: '0511',
      prd_url: 'https://docs.popo.netease.com/lingxi/abc?a=1&b=2',
      prd_title: 'PRD 文档',
      bundles: [
        {
          module: 'rn-demo',
          version: '1.0.0',
          febase_url:
            'https://febase.netease.com/application/sprint/detail?tenantId=1&groupId=114&appId=14891&sprintId=80168',
          febase_title: 'febase 发布单 (#80168)',
        },
      ],
    },
    {
      noClientChanges: true,
      android: {
        appVer: '9.6.40',
        branch: 'release-20261130',
        buildVer: '261201181701',
        detailUrl: 'http://st.qa.igame.163.com/martinFront/package/detail?packageKey=abc&foo=1',
        downloadUrl: 'https://d3.music.126.net/abc.apk',
        popoQrUrl: 'https://office.netease.com/api/admin/file/download?path=popo/qr.png&extra=1',
      },
      ios: null,
    }
  );

  assert.ok(html.includes('A &amp; B &lt;测试&gt; Bugbash 文档'));
  assert.ok(html.includes('href="https://docs.popo.netease.com/lingxi/abc?a=1&b=2"'));
  assert.ok(
    html.includes(
      'href="https://febase.netease.com/application/sprint/detail?tenantId=1&groupId=114&appId=14891&sprintId=80168"'
    )
  );
  assert.ok(html.includes('本次需求无客户端代码修改，提供最新 release 分支'));
  assert.ok(
    html.includes(
      '\n<img src="https://office.netease.com/api/admin/file/download?path=popo/qr.png&extra=1" />\n'
    )
  );

  const check = verifyBugbashHtml(html, 1);
  assert.equal(check.ok, true);
  assert.deepEqual(check.missingChapters, []);
  assert.equal(check.imgCount, 1);
  assert.equal(check.hasNestedImg, false);
  assert.deepEqual(check.corruptedLinks, []);
});

test('selectBestPackerRecord filters offline/failed/simulator and prefers right templates', () => {
  const androidPick = selectBestPackerRecord(
    [
      {
        templateName: 'Android测试包',
        result: 'success',
        offline: true,
        createdAt: 300,
        qrUrlX32X64: 'https://cdn/offline.png',
      },
      {
        templateName: '勿用自动化测试Release',
        result: 'success',
        offline: false,
        createdAt: 250,
        qrUrlX32X64: 'https://cdn/ignore.png',
      },
      {
        templateName: 'Android测试包',
        result: 'success',
        offline: false,
        createdAt: 200,
        appVer: '9.6.40',
        buildVer: '261201',
        gitBranch: 'release-20261130',
        qrUrl: 'https://cdn/old32.png',
        qrUrlX32X64: 'https://cdn/x32x64.png',
        hzAppUrlX32X64: 'http://detail/x32x64',
        downloadUrlX32X64: 'https://dl/x32x64.apk',
      },
      {
        templateName: 'Android发布包(Release)',
        result: 'success',
        offline: false,
        createdAt: 210,
        qrUrlX32X64: 'https://cdn/release.png',
      },
    ],
    'android'
  );
  assert.equal(androidPick.qrUrl, 'https://cdn/x32x64.png');
  assert.equal(androidPick.templateName, 'Android测试包');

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
        buildVer: '100.1',
        gitBranch: 'release/20261130',
        qrUrl: 'https://cdn/new1.png',
        hzAppUrl: 'http://detail/ios',
        downloadUrl: 'https://dl/ios.ipa',
      },
    ],
    'ios'
  );
  assert.equal(iosPick.qrUrl, 'https://cdn/new1.png');
  assert.equal(iosPick.templateName, 'iOS_测试包_new1');
});

test('unwrapPopoResponse detects hard auth failure and expired token', () => {
  assert.throws(
    () => unwrapPopoResponse({ ok: false, code: 'FABRIC_AUTH_LOGIN_REQUIRED' }),
    (err) => err instanceof PopoAuthError && err.authCode === 'FABRIC_AUTH_LOGIN_REQUIRED'
  );
  assert.throws(
    () => unwrapPopoResponse({ ok: true, data: { code: 'FABRIC_EXPIRED' } }),
    (err) => err instanceof PopoAuthError && err.authCode === 'FABRIC_EXPIRED'
  );
});

test('runCreateBugbash performs full 7-step flow with two-phase QR upload and read-back verification', async () => {
  const popoCalls = [];
  const tempFiles = new Map();
  let storedDocHtml = '';

  const deps = {
    now: () => new Date('2026-12-08T10:00:00+08:00'),
    mwsUpdate: async () => {},
    callMws: async (service, method, payload) => {
      if (service === 'overmind' && method === 'issue-get-issue-detail') {
        if (payload.json.issueKey === 'OMMUSIC-3966895') {
          return {
            code: 200,
            result: {
              fields: [
                { name: '标题', value: '【基础社区-大前端-前端发布】【年报】笔记发布相关需求' },
                { name: '优先级', value: 'P0' },
                { name: '经办人', value: '周世铁' },
                { name: '验证人', value: '楼斌' },
                { name: '报告人', value: '王云庆' },
                { name: '关联父需求', value: 'OMMUSIC-3953947' },
                { name: '所属迭代', value: "JiraSimpleSprintDTO{id=1, name='基础社区20261201'}" },
              ],
            },
          };
        }
        return { code: 200, result: { fields: [] } };
      }
      if (service === 'overmind' && method === 'issue-list-children') {
        return {
          code: 200,
          result: {
            children: [
              { key: 'OMMUSIC-A1', title: '【大前端-Android发布】年报', assignee: '周世铁' },
              { key: 'OMMUSIC-S1', title: '【服务端】年报', assignee: '王辉' },
            ],
          },
        };
      }
      if (service === 'overmind' && method === 'devchange-get-dev-change') {
        if (payload.json.entityId === 'OMMUSIC-3966895') {
          return {
            code: 200,
            result: {
              branchDtos: [
                {
                  applicationName: 'rn-community-note-publish',
                  branchName: 'feat/OMMUSIC-3966895$$80168',
                  febaseAppId: 14891,
                  gitUrl: 'ssh://git@g.hz.netease.com:22222/fe/rn-community-note-publish.git',
                },
                {
                  applicationName: '@music/ct-topic-list',
                  branchName: 'feat/OMMUSIC-3966895',
                  febaseAppId: null,
                  gitUrl: 'ssh://git@g.hz.netease.com:22222/fe/ct-topic-list.git',
                },
              ],
            },
          };
        }
        // Client subtask has NO branches -> triggers Scenario B (latest release branch)
        return { code: 200, result: { branchDtos: [] } };
      }
      if (service === 'overmind' && method === 'issue-listmobiletriplecr') {
        return { code: 200, result: [] };
      }
      if (service === 'febase' && method === 'sprint-my-list') {
        return { code: 200, data: JSON.stringify([{ id: 80168, appId: 14891, groupId: 114 }]) };
      }
      if (service === 'overmind' && method === 'list-packer-record') {
        if (
          payload.params.appName === 'CloudMusicAndroid' &&
          payload.params.branchName === 'release-20261130'
        ) {
          return {
            code: 200,
            result: [
              {
                templateName: 'Android测试包',
                result: 'success',
                offline: false,
                createdAt: 1000,
                appVer: '9.6.40',
                buildVer: '261201181701',
                gitBranch: 'release-20261130',
                qrUrlX32X64: 'https://d3.music.126.net/android-qr.png',
                hzAppUrlX32X64: 'http://st.qa.igame.163.com/pkg/android',
                downloadUrlX32X64: 'https://d3.music.126.net/android.apk',
              },
            ],
          };
        }
        if (
          payload.params.appName === 'CloudMusiciPhone' &&
          payload.params.branchName === 'release/20261130'
        ) {
          return {
            code: 200,
            result: [
              {
                templateName: 'iOS_测试包_new1',
                result: 'success',
                offline: false,
                createdAt: 1000,
                appVer: '9.6.40',
                buildVer: '100.261130',
                gitBranch: 'release/20261130',
                qrUrl: 'https://d3.music.126.net/ios-qr.png',
                hzAppUrl: 'http://st.qa.igame.163.com/pkg/ios',
                downloadUrl: 'https://d3.music.126.net/ios.ipa',
              },
            ],
          };
        }
        return { code: 200, result: [] };
      }
      throw new Error(`Unexpected mws call: ${service} ${method}`);
    },
    withTempFile: async (prefix, ext, content, fn) => {
      const p = `/tmp/mock-${prefix}${tempFiles.size}${ext}`;
      tempFiles.set(p, content);
      return fn(p);
    },
    callPopo: async (method, params) => {
      popoCalls.push({ method, params });
      if (method === 'doc_get_folder_children') {
        if (params.folderId === DEFAULT_DEV_RECORDS_FOLDER_ID) {
          return wrapPopo({
            list: [{ name: '_模板', docId: 'tpl_folder', type: 0 }],
          });
        }
        return wrapPopo({ list: [] });
      }
      if (method === 'doc_create_doc') {
        if (params.docType === 0) {
          return wrapPopo({ docId: 'folder_new_1', url: 'https://docs.popo.netease.com/drive/folder/folder_new_1' });
        }
        const initial = tempFiles.get(params.content.replace(/^@text:/, ''));
        assert.ok(!initial.includes('https://d3.music.126.net/android-qr.png'), 'Must NOT embed CDN QR directly');
        storedDocHtml = `<doc>${initial}</doc>`;
        return wrapPopo({ docId: 'doc_new_1', url: 'https://docs.popo.netease.com/lingxi/doc_new_1' });
      }
      if (method === 'doc_upload_file_from_url') {
        assert.equal(params.docId, 'doc_new_1');
        const suffix = params.url.includes('android') ? 'android' : 'ios';
        return wrapPopo(`https://office.netease.com/api/admin/file/download?path=popo/${suffix}.png`);
      }
      if (method === 'doc_update_doc') {
        const rawCmd = tempFiles.get(params.command.replace(/^@file:/, ''));
        const cmd = JSON.parse(rawCmd);
        assert.equal(cmd.type, 'doc.replace_page');
        storedDocHtml = cmd.content;
        return wrapPopo({ success: true });
      }
      if (method === 'doc_get_doc_detail') {
        return wrapPopo({ content: storedDocHtml, type: 1 });
      }
      throw new Error(`Unexpected popo call: ${method}`);
    },
  };

  const opts = parseArgs(['create', '--issue', 'OMMUSIC-3966895']);
  const { exitCode, result } = await runCreateBugbash(opts, deps);

  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(result.ok, true);
  assert.equal(result.action, 'created');
  assert.equal(result.docId, 'doc_new_1');
  assert.equal(result.folderId, 'folder_new_1');
  assert.equal(result.folderAction, 'created');
  assert.equal(result.packages.noClientChanges, true);
  assert.equal(result.verification.ok, true);
  assert.equal(result.verification.imgCount, 2);
  assert.equal(result.verification.chaptersFound.length, REQUIRED_CHAPTERS.length);
  assert.equal(result.bundles.length, 2);
  assert.ok(result.bundles[0].febase_url.includes('groupId=114&appId=14891&sprintId=80168'));
  assert.ok(result.bundles[1].febase_url.includes('npm 组件库'));
  assert.ok(result.missingFields.includes('Bugbash 日期'));
  assert.ok(result.missingFields.includes('测试账号'));

  // Confirm two-phase ordering: create -> upload x2 -> update -> get_detail
  const methods = popoCalls.map((c) => c.method);
  assert.deepEqual(methods, [
    'doc_get_folder_children',
    'doc_create_doc',
    'doc_get_folder_children',
    'doc_create_doc',
    'doc_upload_file_from_url',
    'doc_upload_file_from_url',
    'doc_update_doc',
    'doc_get_doc_detail',
  ]);
});

test('runCreateBugbash refreshes once on FABRIC_EXPIRED and stops immediately on FABRIC_AUTH_LOGIN_REQUIRED', async () => {
  let refreshCount = 0;
  let attempts = 0;

  const opts = parseArgs(['create', '--name', '测试需求', '--skip-mws', '--dry-run']);
  const { exitCode, result } = await runCreateBugbash(opts, {
    refreshPopoAuth: async () => {
      refreshCount += 1;
    },
    callPopo: async () => {
      attempts += 1;
      if (attempts === 1) {
        return { ok: false, code: 'FABRIC_EXPIRED' };
      }
      return wrapPopo({ list: [] });
    },
  });
  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(result.action, 'dry-run');
  assert.equal(refreshCount, 1);

  let hardAttempts = 0;
  let hardRefresh = 0;
  await assert.rejects(
    () =>
      runCreateBugbash(opts, {
        refreshPopoAuth: async () => {
          hardRefresh += 1;
        },
        callPopo: async () => {
          hardAttempts += 1;
          return { ok: false, code: 'FABRIC_AUTH_LOGIN_REQUIRED' };
        },
      }),
    (err) => err instanceof PopoAuthError && err.authCode === 'FABRIC_AUTH_LOGIN_REQUIRED'
  );
  assert.equal(hardAttempts, 1);
  assert.equal(hardRefresh, 0);
});

test('runCreateBugbash supports idempotent update, conflict fail, and graceful mws degradation', async () => {
  let updatedDocId = null;
  let stored = '';
  const files = new Map();

  const baseDeps = {
    mwsUpdate: async () => {
      throw new Error('offline');
    },
    callMws: async () => {
      throw new Error('network error');
    },
    withTempFile: async (prefix, ext, content, fn) => {
      const p = `/tmp/${prefix}${files.size}${ext}`;
      files.set(p, content);
      return fn(p);
    },
    callPopo: async (method, params) => {
      if (method === 'doc_get_folder_children') {
        if (params.folderId === DEFAULT_DEV_RECORDS_FOLDER_ID) {
          return wrapPopo({
            list: [{ name: '[0511] 歌单页改版', docId: 'fld_1', type: 0 }],
          });
        }
        return wrapPopo({
          list: [
            {
              name: '歌单页改版 Bugbash 文档',
              docId: 'existing_doc_1',
              type: 1,
              url: 'https://docs.popo.netease.com/lingxi/existing_doc_1',
            },
          ],
        });
      }
      if (method === 'doc_update_doc') {
        updatedDocId = params.docId;
        const cmd = JSON.parse(files.get(params.command.replace(/^@file:/, '')));
        stored = cmd.content;
        return wrapPopo({ success: true });
      }
      if (method === 'doc_get_doc_detail') {
        return wrapPopo({ content: stored, type: 1 });
      }
      throw new Error(`Unexpected popo call: ${method}`);
    },
  };

  // Default onExists=update reuses existing_doc_1 even if mws failed
  const updateRes = await runCreateBugbash(
    parseArgs(['create', '--issue', 'OMMUSIC-100', '--name', '歌单页改版']),
    baseDeps
  );
  assert.equal(updateRes.exitCode, EXIT_CODES.OK);
  assert.equal(updateRes.result.action, 'updated');
  assert.equal(updatedDocId, 'existing_doc_1');
  assert.ok(updateRes.result.warnings.length > 0);
  assert.ok(updateRes.result.missingFields.includes('Bundle 包 / Febase 发布单地址'));

  // --on-exists fail returns EXISTS_CONFLICT
  const conflictRes = await runCreateBugbash(
    parseArgs(['create', '--name', '歌单页改版', '--skip-mws', '--on-exists', 'fail']),
    baseDeps
  );
  assert.equal(conflictRes.exitCode, EXIT_CODES.EXISTS_CONFLICT);
  assert.equal(conflictRes.result.ok, false);
  assert.equal(conflictRes.result.action, 'conflict');
});

test('runCreateBugbash uses client feature branch when client subtask has changes', async () => {
  const packerCalls = [];
  const opts = parseArgs(['create', '--issue', 'OMMUSIC-200', '--dry-run']);

  const { exitCode, result } = await runCreateBugbash(opts, {
    mwsUpdate: async () => {},
    callMws: async (service, method, payload) => {
      if (service === 'overmind' && method === 'issue-get-issue-detail') {
        return {
          code: 200,
          result: {
            fields: [
              { name: '标题', value: '【大前端】客户端联动需求' },
              { name: '关联父需求', value: 'OMMUSIC-199' },
            ],
          },
        };
      }
      if (service === 'overmind' && method === 'issue-list-children') {
        return {
          code: 200,
          result: {
            children: [
              { key: 'OMMUSIC-201', title: 'Android发布-客户端联动' },
              { key: 'OMMUSIC-202', title: 'iPhone发布-客户端联动' },
            ],
          },
        };
      }
      if (service === 'overmind' && method === 'devchange-get-dev-change') {
        if (payload.json.entityId === 'OMMUSIC-201') {
          return {
            code: 200,
            result: {
              branchDtos: [{ applicationName: 'CloudMusicAndroid', branchName: 'feat/android-201' }],
            },
          };
        }
        if (payload.json.entityId === 'OMMUSIC-202') {
          return {
            code: 200,
            result: {
              branchDtos: [{ applicationName: 'CloudMusiciPhone', branchName: 'feat/ios-202' }],
            },
          };
        }
        return { code: 200, result: { branchDtos: [] } };
      }
      if (service === 'overmind' && method === 'list-packer-record') {
        packerCalls.push(payload.params);
        if (payload.params.appName === 'CloudMusicAndroid') {
          return {
            code: 200,
            result: [
              {
                templateName: 'Android测试包',
                result: 'success',
                offline: false,
                createdAt: 10,
                appVer: '9.6.50',
                buildVer: '111',
                gitBranch: 'feat/android-201',
                qrUrlX32X64: 'https://cdn/a.png',
              },
            ],
          };
        }
        return {
          code: 200,
          result: [
            {
              templateName: 'iOS_测试包_new1',
              result: 'success',
              offline: false,
              createdAt: 10,
              appVer: '9.6.50',
              buildVer: '222',
              gitBranch: 'feat/ios-202',
              qrUrl: 'https://cdn/i.png',
            },
          ],
        };
      }
      return { code: 200, result: [] };
    },
    callPopo: async () => wrapPopo({ list: [] }),
  });

  assert.equal(exitCode, EXIT_CODES.OK);
  assert.equal(result.packages.noClientChanges, false);
  assert.equal(result.packages.android.branch, 'feat/android-201');
  assert.equal(result.packages.ios.branch, 'feat/ios-202');
  assert.deepEqual(packerCalls, [
    { appName: 'CloudMusicAndroid', branchName: 'feat/android-201' },
    { appName: 'CloudMusiciPhone', branchName: 'feat/ios-202' },
  ]);
});
