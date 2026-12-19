import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { startServer } from '../dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(__dirname, '../../cli/dist/index.js');

function runCli(args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [cliPath, ...args],
      {
        cwd: options.cwd || process.cwd(),
        env: { ...process.env, ...(options.env || {}) },
        maxBuffer: 10 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const wrapped = new Error(
            `CLI failed (${err.code}): tmind ${args.join(' ')}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`
          );
          wrapped.code = err.code;
          wrapped.stdout = stdout;
          wrapped.stderr = stderr;
          reject(wrapped);
          return;
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

test('tmind ctl tool supports list, plan, run, wait, status, logs, follow-up, daemon stop, cleanup, and skill install', async () => {
  const prevHome = process.env.TMIND_HOME;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-ctl-tool-test-'));
  const projectDir = path.join(tmpDir, 'demo-project');
  const skillsDir = path.join(tmpDir, 'skills-out');
  fs.mkdirSync(projectDir, { recursive: true });
  process.env.TMIND_HOME = tmpDir;

  let server;
  try {
    server = await startServer({ port: 0, host: '127.0.0.1', workspaceCwd: tmpDir });
    const base = server.url;
    const cliEnv = { TMIND_HOME: tmpDir, TMIND_SERVER_URL: base };

    // Install test plugins: interactive oneshot, daemon, cleanable, and config-only
    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'demo-session',
          name: '演示交互插件',
          description: '支持参数校验与后续对话的测试插件',
          category: '测试',
          mode: 'oneshot',
          provides: {
            sessionId: '{{output.json.sessionId}}',
            cwd: '{{output.json.cwd}}',
          },
          externalUrl: '{{output.json.url}}',
          titleTemplate: '{{params.msg}}',
          params: [
            {
              key: 'msg',
              label: '消息内容',
              type: 'text',
              required: true,
            },
            {
              key: 'pause',
              label: '暂停等待追问',
              type: 'boolean',
              default: false,
            },
          ],
          command:
            'node -e "const pause=process.argv[2]===\'true\'; console.log(JSON.stringify({ sessionId: \'sess_1\', cwd: process.cwd(), msg: process.argv[1], url: \'https://example.test/sess_1\' })); process.exit(pause ? 2 : 0);" {{shell:params.msg}} {{shell:params.pause}}',
          awaitInputExitCodes: [2],
          followUp: {
            requiresContext: ['sessionId'],
            placeholder: '继续输入…',
            command:
              'printf "followup:%s:%s\\n" {{shell:context.sessionId}} {{shell:input}}',
          },
        },
      }),
    });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'demo-daemon',
          name: '演示后台服务',
          category: '开发',
          mode: 'daemon',
          readyPattern: 'DAEMON_READY',
          command: 'node -e "console.log(\'DAEMON_READY\'); setInterval(() => {}, 1000);"',
        },
      }),
    });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'demo-cleanable',
          name: '演示可清理插件',
          category: '开发',
          mode: 'oneshot',
          provides: {
            artifactFile: '{{output.json.artifactFile}}',
          },
          cleanup: {
            requiresContext: ['artifactFile'],
            resourceLabel: 'temp-file',
            command: 'rm -f {{shell:context.artifactFile}}',
          },
          params: [{ key: 'file', label: '文件路径', type: 'text', required: true }],
          command:
            'node -e "const fs=require(\'fs\'); fs.writeFileSync(process.argv[1], \'data\'); console.log(JSON.stringify({ artifactFile: process.argv[1] }));" {{shell:params.file}}',
        },
      }),
    });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'demo-consumer',
          name: '演示下游消费插件',
          category: '测试',
          mode: 'oneshot',
          params: [
            { key: 'session', label: '会话 ID', type: 'text', required: true },
          ],
          command:
            'printf "consumed:%s:%s:%s\\n" {{shell:params.session || shell:context.sessionId}} {{shell:context.cwd}} {{shell:context.extraTag}}',
        },
      }),
    });

    await fetch(`${base}/api/tools/install`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest: {
          id: 'demo-config',
          name: '演示配置插件',
          category: 'AI',
          mode: 'config',
          command: '',
          configure: {
            saveCommand: 'echo saved',
            params: [{ key: 'k', label: 'Key', type: 'text' }],
          },
        },
      }),
    });

    // 1. tmind ctl tool list --json & --runnable
    const listAll = JSON.parse(
      (await runCli(['ctl', 'tool', 'list', '--json'], { env: cliEnv })).stdout
    );
    assert.equal(listAll.tools.length, 5);
    assert.equal(listAll.tools.find((t) => t.id === 'demo-config')?.runnable, false);

    const listRunnable = JSON.parse(
      (await runCli(['ctl', 'tool', 'list', '--runnable', '--json'], { env: cliEnv })).stdout
    );
    assert.equal(listRunnable.tools.length, 4);

    // 2. tmind ctl tool plan by substring & missing required param
    const planMissing = JSON.parse(
      (
        await runCli(['ctl', 'tool', 'plan', '演示交互', '--cwd', projectDir, '--json'], {
          env: cliEnv,
        })
      ).stdout
    );
    assert.equal(planMissing.tool.id, 'demo-session');
    assert.equal(planMissing.ready, false);
    assert.deepEqual(
      planMissing.missingParams.map((m) => m.key),
      ['msg']
    );

    // Plan with provided param -> ready=true
    const planReady = JSON.parse(
      (
        await runCli(
          [
            'ctl',
            'tool',
            'plan',
            'demo-session',
            '--cwd',
            projectDir,
            '--param',
            'msg=hello',
            '--param',
            'pause=true',
            '--json',
          ],
          { env: cliEnv }
        )
      ).stdout
    );
    assert.equal(planReady.ready, true);
    assert.equal(planReady.resolvedParams.pause, true);

    // 3. tmind ctl tool run (waiting outcome) + follow-up + status + logs
    const runWaiting = JSON.parse(
      (
        await runCli(
          [
            'ctl',
            'tool',
            'run',
            'demo-session',
            '--cwd',
            projectDir,
            '--params',
            JSON.stringify({ msg: 'hello world', pause: true }),
          ],
          { env: cliEnv }
        )
      ).stdout
    );
    assert.equal(runWaiting.outcome, 'waiting');
    assert.equal(runWaiting.canFollowUp, true);
    assert.equal(runWaiting.resolvedContext?.sessionId, 'sess_1');
    assert.equal(runWaiting.externalUrl, 'https://example.test/sess_1');
    assert.ok(runWaiting.webUrl.includes(`?toolRun=${runWaiting.runId}`));
    assert.ok(runWaiting.outputTail.includes(fs.realpathSync(projectDir)));

    const followUpRes = JSON.parse(
      (
        await runCli(
          ['ctl', 'tool', 'follow-up', runWaiting.runId, '--message', 'next step'],
          { env: cliEnv }
        )
      ).stdout
    );
    assert.equal(followUpRes.outcome, 'success');
    assert.equal(followUpRes.ok, true);
    assert.ok(followUpRes.outputTail.includes('followup:sess_1:next step'));

    const statusMd = (
      await runCli(['ctl', 'tool', 'status', runWaiting.runId, '--format', 'markdown'], {
        env: cliEnv,
      })
    ).stdout;
    assert.ok(statusMd.includes('## Tool Run Result: `success`'));
    assert.ok(statusMd.includes(runWaiting.webUrl));

    const logsOut = (
      await runCli(['ctl', 'tool', 'logs', runWaiting.runId, '--tail', '50'], {
        env: cliEnv,
      })
    ).stdout;
    assert.ok(logsOut.includes('followup:sess_1:next step'));

    // 3b. Chain downstream tool using --from-run and --context
    const chainedPlan = JSON.parse(
      (
        await runCli(
          [
            'ctl',
            'tool',
            'plan',
            'demo-consumer',
            '--from-run',
            runWaiting.runId,
            '--context',
            JSON.stringify({ extraTag: 'step2' }),
            '--json',
          ],
          { env: cliEnv }
        )
      ).stdout
    );
    assert.equal(chainedPlan.ready, true);
    assert.equal(chainedPlan.baseContext.sessionId, 'sess_1');
    assert.equal(chainedPlan.baseContext.extraTag, 'step2');

    const chainedRun = JSON.parse(
      (
        await runCli(
          [
            'ctl',
            'tool',
            'run',
            'demo-consumer',
            '--from-run',
            runWaiting.runId,
            '--context',
            JSON.stringify({ extraTag: 'step2' }),
          ],
          { env: cliEnv }
        )
      ).stdout
    );
    assert.equal(chainedRun.outcome, 'success');
    assert.ok(
      chainedRun.outputTail.includes(`consumed:sess_1:${fs.realpathSync(projectDir)}:step2`)
    );

    // 4. Daemon tool run (--no-wait -> wait -> ready -> stop)
    const daemonStarted = JSON.parse(
      (
        await runCli(['ctl', 'tool', 'run', 'demo-daemon', '--cwd', projectDir, '--no-wait'], {
          env: cliEnv,
        })
      ).stdout
    );
    assert.equal(daemonStarted.ok, true);
    assert.equal(daemonStarted.started, true);

    const daemonReady = JSON.parse(
      (
        await runCli(['ctl', 'tool', 'wait', daemonStarted.runId, '--timeout', '15'], {
          env: cliEnv,
        })
      ).stdout
    );
    assert.equal(daemonReady.outcome, 'ready');
    assert.equal(daemonReady.ok, true);
    assert.ok(daemonReady.pid > 0);

    const daemonStopped = JSON.parse(
      (await runCli(['ctl', 'tool', 'stop', daemonStarted.runId], { env: cliEnv })).stdout
    );
    assert.equal(daemonStopped.ok, true);
    assert.equal(daemonStopped.status, 'stopped');

    // 5. Cleanable tool run -> cleanup removes artifact
    const artifactFile = path.join(projectDir, 'artifact.txt');
    const cleanableRun = JSON.parse(
      (
        await runCli(
          ['ctl', 'tool', 'run', 'demo-cleanable', '--cwd', projectDir, '--param', `file=${artifactFile}`],
          { env: cliEnv }
        )
      ).stdout
    );
    assert.equal(cleanableRun.outcome, 'success');
    assert.equal(fs.existsSync(artifactFile), true);

    const cleanupRes = JSON.parse(
      (await runCli(['ctl', 'tool', 'cleanup', cleanableRun.runId], { env: cliEnv })).stdout
    );
    assert.equal(cleanupRes.ok, true);
    assert.equal(fs.existsSync(artifactFile), false);

    // 6. tmind ctl tool runs lists our standalone runs
    const runsRes = JSON.parse(
      (await runCli(['ctl', 'tool', 'runs', '--json'], { env: cliEnv })).stdout
    );
    assert.ok(runsRes.toolRuns.some((r) => r.id === runWaiting.runId));

    // 7. tmind skill install installs both tmind-pipeline and tmind-tool
    const installRes = await runCli(['skill', 'install', '--dir', skillsDir], { env: cliEnv });
    assert.ok(installRes.stdout.includes('installed tmind-pipeline'));
    assert.ok(installRes.stdout.includes('installed tmind-tool'));
    const installedToolSkill = path.join(skillsDir, 'tmind-tool', 'SKILL.md');
    assert.ok(fs.existsSync(installedToolSkill));
    assert.ok(fs.readFileSync(installedToolSkill, 'utf-8').includes('name: tmind-tool'));
  } finally {
    if (server) await server.close();
    if (prevHome === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
