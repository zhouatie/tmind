import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  DEFAULT_CONFIG,
  expandHome,
  formatPlaybookOptions,
  getConfigPath,
  getPlaybooksDir,
  loadRegisteredPlaybooks,
  normalizePlatform,
  readConfig,
  readConfigForm,
  registerPlaybookFromFile,
  removeRegisteredPlaybook,
  toBool,
  writeConfigForm,
} from './config.mjs';
import {
  formatDeviceOptions,
  inferPlatformFromDeviceId,
  listAvailableDevices,
} from './devices.mjs';
import {
  applyCaseResultFallback,
  markTreeNode,
  markTreeNodesBatch,
  prepareIsolatedRunTree,
  resetTreeStatuses,
  summarizeSelectedTree,
  summarizeTree,
} from './tree.mjs';
import {
  buildCaseContinuePrompt,
  buildFinalizePrompt,
  buildFollowUpPrompt,
  buildInitialTestPrompt,
} from './prompt.mjs';

export const CALLER_ID = 't3-autotest';

export function formatHelp() {
  return `t3-autotest-cli — 基于 T3 Code 内置 Device (agent-device) / Browser (preview) 能力的通用自动化测试 CLI

用法:
  t3-autotest-cli run [options]                   启动 T3 Code 自动化测试会话
  t3-autotest-cli follow-up [options]             向已有 T3 Code 测试会话继续发送指令
  t3-autotest-cli devices [options]               列出本机可用 iOS 模拟器 / Android 设备与模拟器
  t3-autotest-cli playbooks list [options]        列出已注册的领域提示词包（~/.config/t3-autotest/playbooks）
  t3-autotest-cli playbooks show <id>             查看指定领域提示词包详情
  t3-autotest-cli playbooks register --file <p>   注册/更新领域提示词包（支持 .json / .md）
  t3-autotest-cli playbooks remove <id>           移除指定领域提示词包
  t3-autotest-cli tree mark [options]             实时更新导图节点状态
  t3-autotest-cli tree mark-batch [options]       批量更新导图节点状态
  t3-autotest-cli tree reset --file <path>        重置导图节点状态
  t3-autotest-cli tree summary --file <path>      输出导图统计摘要
  t3-autotest-cli config <path|show|read-form|write-form> [options]

run 常用选项:
  --cwd, -C <dir>                 工作目录（默认当前目录）
  --platform <auto|ios|android|web>
                                  目标平台（默认跟随全局配置或自动推断）
  --device <id>                   目标设备 / 模拟器 UDID 或序列号
  --target <app-or-url>           目标应用包名 / Bundle ID / 深链 / Web URL
  --metro-port <port>             可选：本地 Metro 端口（供 RN 热重载复用）
  --h5-url <url>                  可选：本地 H5 地址
  --cases <text>                  用例清单与验收条件
  --cases-file <file>             用例文件路径
  --env-notes <text>              账号、路由与环境前置说明
  --parent-output-file <file>     上游节点输出文件
  --tree-file <file>              实时进度导图文件路径（treeViewFile）
  --playbook <id|none>            领域提示词包 ID（留空跟随全局默认；none 表示纯通用模式）
  --extra-prompt <text>           本次运行附加底层提示词
  --prompt-file <file>            本次运行附加提示词文件
  --title <text>                  自定义 T3 会话标题
  --thread <id>                   复用已有 T3 Thread ID 继续执行
  --ai-profile <profile>          agent-cli 模型档位（默认 coding）
  --ai-model <model>              显式指定 T3 模型
  --timeout-minutes <n>           单次超时分钟数（默认跟随全局配置，60）
  --pause-for-chat                创建 T3 会话后以退出码 2 暂停等待人工交互
  --auto-open                     创建/启动后在浏览器或 T3 中打开会话链接
  --no-orchestrate-cases          关闭导图多场景自动逐条推进（改为单轮一次性执行）
  --no-isolate-tree               直接原地更新传入的 tree-file（不复制到 runDir）
  --run-dir <dir>                 自定义产物与报告目录
  --dry-run                       仅预演组装后的提示词与执行计划，不调用 T3 Code
  --json                          以标准 JSON 输出结果
`;
}

export function stripAnsi(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

export function pickNonEmptyString(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

export function defaultExecCmd(cmd, args = [], opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd || process.cwd(),
      env: opts.env || process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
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
      const text = chunk.toString('utf-8');
      stderr += text;
      if (opts.forwardStderr && typeof opts.stderrWrite === 'function') {
        opts.stderrWrite(text);
      }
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

    if (opts.stdinText !== undefined && opts.stdinText !== null) {
      child.stdin.write(String(opts.stdinText));
    }
    child.stdin.end();
  });
}

export function writeTmindContext(updates, { env = process.env, fs: fsImpl = fs } = {}) {
  const contextFile = env?.TMIND_CONTEXT_FILE;
  if (!contextFile || !updates || typeof updates !== 'object') return;
  let existing = {};
  try {
    if (fsImpl.existsSync(contextFile)) {
      const parsed = JSON.parse(fsImpl.readFileSync(contextFile, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    }
  } catch {
    existing = {};
  }
  const merged = { ...existing };
  for (const [k, v] of Object.entries(updates)) {
    if (v !== undefined && v !== null && v !== '') {
      merged[k] = v;
    }
  }
  try {
    fsImpl.mkdirSync(path.dirname(contextFile), { recursive: true });
    fsImpl.writeFileSync(contextFile, `${JSON.stringify(merged, null, 2)}\n`, 'utf-8');
  } catch {
    // ignore write failures
  }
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
  let command = 'run';
  let subcommand = '';
  const first = args[0].trim().toLowerCase();

  if (!first.startsWith('-')) {
    if (
      ['run', 'follow-up', 'devices', 'playbooks', 'tree', 'config', 'help'].includes(first)
    ) {
      command = first;
      idx = 1;
      if (
        ['playbooks', 'tree', 'config'].includes(command) &&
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
    'dry-run',
    'pause-for-chat',
    'auto-open',
    'open',
    'include-auto',
    'include-default',
    'include-none',
    'no-none',
    'orchestrate-cases',
    'no-orchestrate-cases',
    'no-isolate-tree',
    'cascade',
    'no-cascade',
    'schema',
    'stdin',
  ]);

  const flags = {};
  const positionals = [];

  for (; idx < args.length; idx++) {
    const token = args[idx];
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (token === '-C') {
      flags.cwd = args[idx + 1] ?? '';
      idx += 1;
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

  if (flags.help) {
    command = 'help';
  }
  return { command, subcommand, positionals, flags };
}

function parseJsonFromStdout(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const idx = trimmed.lastIndexOf('\n{');
    if (idx >= 0) {
      try {
        return JSON.parse(trimmed.slice(idx + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function invokeAgentCliT3(
  {
    action, // 'start' | 'create' | 'send'
    cwd,
    prompt,
    title = '',
    threadId = '',
    profile = '',
    model = '',
    timeoutMs = 0,
    pauseForChat = false,
    autoOpen = false,
  },
  deps = {}
) {
  const execCmd = deps.execCmd || defaultExecCmd;
  const env = { ...(deps.env || process.env) };
  delete env.CLAUDECODE;
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));

  let args;
  let stdinText;
  if (action === 'send') {
    args = ['send', '--thread', threadId, '--message', prompt, '--json'];
    if (timeoutMs > 0) args.push('--timeout-ms', String(timeoutMs));
  } else if (action === 'create') {
    args = ['create', '--caller', CALLER_ID, '--cwd', cwd, '--json'];
    if (pauseForChat) args.push('--wait-continue');
    if (autoOpen) args.push('--open');
    if (title) args.push('--title', title);
    if (threadId) args.push('--thread', threadId);
    if (profile) args.push('--profile', profile);
    if (model) args.push('--model', model);
    if (prompt) args.push('--prompt', prompt);
  } else {
    args = [
      'start',
      '--caller',
      CALLER_ID,
      '--backend',
      't3',
      '--cwd',
      cwd,
      '--mode',
      'edit',
      '--json',
    ];
    if (title) args.push('--title', title);
    if (threadId) args.push('--thread', threadId);
    if (profile) args.push('--profile', profile);
    if (model) args.push('--model', model);
    if (timeoutMs > 0) args.push('--timeout-ms', String(timeoutMs));
    args.push('--prompt', '-');
    stdinText = prompt;
  }

  const res = await execCmd('agent-cli', args, {
    cwd,
    env,
    stdinText,
    timeoutMs: timeoutMs > 0 ? timeoutMs + 15_000 : 0,
    forwardStderr: true,
    stderrWrite,
  });

  const parsed = parseJsonFromStdout(res.stdout);
  const resolvedThreadId = pickNonEmptyString(
    parsed?.threadId,
    parsed?.t3ThreadId,
    threadId
  );
  const resolvedThreadLink = pickNonEmptyString(
    parsed?.threadLink,
    parsed?.t3ThreadLink
  );
  const resolvedTitle = pickNonEmptyString(
    parsed?.threadTitle,
    parsed?.t3ThreadTitle,
    title
  );

  return {
    ok: res.code === 0,
    exitCode: res.code,
    waitingForInput: res.code === 2 || Boolean(parsed?.waitingForInput),
    threadId: resolvedThreadId,
    threadLink: resolvedThreadLink,
    threadTitle: resolvedTitle,
    reply: pickNonEmptyString(
      parsed?.reply,
      parsed?.message,
      parsed ? '' : stripAnsi(res.stdout).trim()
    ),
    error:
      res.code === 0 || res.code === 2
        ? ''
        : pickNonEmptyString(parsed?.error, stripAnsi(res.stderr).trim(), `agent-cli exit ${res.code}`),
  };
}

function buildRunReportMarkdown(summary) {
  const lines = [
    `# T3 自动化测试报告`,
    '',
    `- **状态**: ${summary.status}`,
    `- **平台**: ${summary.platform}`,
    summary.device ? `- **设备**: ${summary.device}` : '',
    summary.target ? `- **目标**: ${summary.target}` : '',
    summary.playbook ? `- **领域提示词包**: ${summary.playbook}` : '',
    summary.t3ThreadId ? `- **T3 Thread ID**: ${summary.t3ThreadId}` : '',
    summary.t3ThreadLink ? `- **T3 会话链接**: ${summary.t3ThreadLink}` : '',
    summary.treeStats?.found
      ? `- **导图进度**: ${summary.treeStats.passed}/${summary.treeStats.total} 通过 · ${summary.treeStats.failed} 失败 · ${summary.treeStats.blocked} 阻塞 · ${summary.treeStats.pending} 未执行`
      : '',
    '',
    '## 执行结论',
    '',
    summary.reply || summary.error || '（无详细文本回复）',
    '',
  ].filter((line) => line !== '');
  return `${lines.join('\n')}\n`;
}

function writeRunReport(runDir, summary, fsImpl = fs) {
  if (!runDir) return '';
  try {
    fsImpl.mkdirSync(runDir, { recursive: true });
    const jsonPath = path.join(runDir, 'report.json');
    const mdPath = path.join(runDir, 'report.md');
    fsImpl.writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf-8');
    fsImpl.writeFileSync(mdPath, buildRunReportMarkdown(summary), 'utf-8');
    return mdPath;
  } catch {
    return '';
  }
}

function resolvePlaybookSelection(requestedPlaybook, config, playbooks) {
  const raw = String(requestedPlaybook ?? '').trim().toLowerCase();
  if (raw === 'none' || raw === 'off' || raw === 'false') {
    return { id: '', playbook: null };
  }
  const targetId = raw || String(config.defaultPlaybook || '').trim().toLowerCase();
  if (!targetId) {
    return { id: '', playbook: null };
  }
  const hit = playbooks[targetId];
  if (!hit && raw) {
    const available = Object.keys(playbooks);
    throw new Error(
      `未找到领域提示词包 "${raw}"${available.length > 0 ? `（可用: ${available.join(', ')}）` : '（当前尚未注册任何提示词包）'}`
    );
  }
  return { id: hit ? hit.id : '', playbook: hit || null };
}

function readOptionalFile(filePath, cwd, fsImpl = fs, maxChars = 40000) {
  if (!filePath) return '';
  const expanded = expandHome(filePath);
  const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(cwd, expanded);
  if (!fsImpl.existsSync(resolved)) return '';
  try {
    const content = fsImpl.readFileSync(resolved, 'utf-8').trim();
    return content.length > maxChars ? `${content.slice(0, maxChars)}\n...(truncated)` : content;
  } catch {
    return '';
  }
}

async function handleDevices(parsed, deps) {
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const platform = normalizePlatform(parsed.flags.platform, 'auto');
  const format = String(parsed.flags.format || 'json').trim().toLowerCase();
  const includeAuto = Boolean(parsed.flags['include-auto']);
  const devices = await listAvailableDevices({ platform }, { execCmd: deps.execCmd || defaultExecCmd });

  if (format === 'options') {
    const options = formatDeviceOptions(devices, { includeAuto, platform });
    stdoutWrite(`${JSON.stringify(options)}\n`);
    return 0;
  }

  stdoutWrite(`${JSON.stringify({ platform, devices }, null, 2)}\n`);
  return 0;
}

async function handlePlaybooks(parsed, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const homeDir = deps.homeDir || os.homedir();
  const configPath = deps.configPath || '';
  const playbooksDir = deps.playbooksDir || '';
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));
  const sub = parsed.subcommand || 'list';
  const commonOpts = { env, homeDir, configPath, playbooksDir, fs: fsImpl };

  if (sub === 'list') {
    const playbooks = loadRegisteredPlaybooks(commonOpts);
    const { config } = readConfig(commonOpts);
    const format = String(parsed.flags.format || (parsed.flags.json ? 'json' : 'text'))
      .trim()
      .toLowerCase();

    if (format === 'options') {
      const options = formatPlaybookOptions(playbooks, {
        includeDefault: Boolean(parsed.flags['include-default']),
        includeNone: !parsed.flags['no-none'],
        defaultPlaybook: config.defaultPlaybook,
      });
      stdoutWrite(`${JSON.stringify(options)}\n`);
      return 0;
    }

    if (format === 'json') {
      stdoutWrite(
        `${JSON.stringify(
          {
            dir: playbooksDir || getPlaybooksDir(env, homeDir, configPath),
            defaultPlaybook: config.defaultPlaybook,
            playbooks: Object.values(playbooks),
          },
          null,
          2
        )}\n`
      );
      return 0;
    }

    const list = Object.values(playbooks).sort((a, b) => a.id.localeCompare(b.id));
    if (list.length === 0) {
      stdoutWrite(
        `尚未注册任何领域提示词包（目录: ${playbooksDir || getPlaybooksDir(env, homeDir, configPath)}）。\n使用 \`t3-autotest-cli playbooks register --file <path.json|path.md>\` 注册。\n`
      );
      return 0;
    }
    for (const pb of list) {
      const mark = pb.id === config.defaultPlaybook ? ' [默认]' : '';
      stdoutWrite(`- ${pb.id}${mark}: ${pb.name}${pb.description ? ` — ${pb.description}` : ''}\n`);
    }
    return 0;
  }

  if (sub === 'show') {
    const id = String(parsed.positionals[0] || parsed.flags.id || '').trim().toLowerCase();
    const playbooks = loadRegisteredPlaybooks(commonOpts);
    if (!id || !playbooks[id]) {
      stderrWrite(`未找到领域提示词包: "${id}"\n`);
      return 1;
    }
    stdoutWrite(`${JSON.stringify(playbooks[id], null, 2)}\n`);
    return 0;
  }

  if (sub === 'register') {
    const file = parsed.flags.file || parsed.positionals[0];
    if (!file) {
      stderrWrite('缺少 --file <path> 参数\n');
      return 1;
    }
    try {
      const saved = registerPlaybookFromFile(file, {
        ...commonOpts,
        idOverride: parsed.flags.id || '',
      });
      stdoutWrite(
        `${JSON.stringify({ ok: true, id: saved.id, name: saved.name, path: saved.sourcePath }, null, 2)}\n`
      );
      return 0;
    } catch (err) {
      stderrWrite(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  if (sub === 'remove' || sub === 'delete') {
    const id = parsed.positionals[0] || parsed.flags.id;
    try {
      const res = removeRegisteredPlaybook(id, commonOpts);
      stdoutWrite(`${JSON.stringify(res, null, 2)}\n`);
      return res.removed ? 0 : 1;
    } catch (err) {
      stderrWrite(`${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  stderrWrite(`未知的 playbooks 子命令: "${sub}"\n`);
  return 1;
}

async function handleTree(parsed, deps) {
  const fsImpl = deps.fs || fs;
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));
  const sub = parsed.subcommand || '';
  const file = parsed.flags.file || parsed.flags['tree-file'] || '';

  if (!file) {
    stderrWrite('缺少 --file <tree.json> 参数\n');
    return 1;
  }

  try {
    if (sub === 'mark') {
      const nodeId = parsed.flags.node || parsed.flags['node-id'] || '';
      const status = String(parsed.flags.status || '').trim().toLowerCase();
      if (!nodeId || !status) {
        stderrWrite('tree mark 需要 --node <id> 与 --status <status>\n');
        return 1;
      }
      const durationMs =
        parsed.flags['duration-ms'] !== undefined
          ? Number(parsed.flags['duration-ms'])
          : undefined;
      markTreeNode(
        file,
        nodeId,
        {
          status,
          error: parsed.flags.error,
          note: parsed.flags.note,
          screenshotPath: parsed.flags.screenshot || parsed.flags['screenshot-path'],
          reportPath: parsed.flags.report || parsed.flags['report-path'],
          durationMs,
          cascade: !parsed.flags['no-cascade'],
        },
        fsImpl
      );
      const stats = summarizeTree(file, fsImpl);
      stdoutWrite(`${JSON.stringify({ ok: true, nodeId, status, stats })}\n`);
      return 0;
    }

    if (sub === 'mark-batch') {
      const rawNodes = String(parsed.flags.nodes || '');
      const ids = rawNodes
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const status = String(parsed.flags.status || '').trim().toLowerCase();
      const { missing } = markTreeNodesBatch(
        file,
        ids,
        {
          status,
          error: parsed.flags.error,
          note: parsed.flags.note,
          screenshotPath: parsed.flags.screenshot || parsed.flags['screenshot-path'],
          cascade: !parsed.flags['no-cascade'],
        },
        fsImpl
      );
      const stats = summarizeTree(file, fsImpl);
      stdoutWrite(`${JSON.stringify({ ok: true, updatedCount: ids.length - missing.length, missing, stats })}\n`);
      return 0;
    }

    if (sub === 'reset') {
      resetTreeStatuses(file, fsImpl);
      const stats = summarizeTree(file, fsImpl);
      stdoutWrite(`${JSON.stringify({ ok: true, stats })}\n`);
      return 0;
    }

    if (sub === 'summary') {
      const stats = summarizeTree(file, fsImpl);
      stdoutWrite(`${JSON.stringify(stats, null, 2)}\n`);
      return 0;
    }
  } catch (err) {
    stderrWrite(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  stderrWrite(`未知的 tree 子命令: "${sub}"\n`);
  return 1;
}

async function handleConfig(parsed, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const homeDir = deps.homeDir || os.homedir();
  const configPath = deps.configPath || '';
  const playbooksDir = deps.playbooksDir || '';
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));
  const sub = parsed.subcommand || 'show';
  const commonOpts = { env, homeDir, configPath, playbooksDir, fs: fsImpl };

  if (sub === 'path') {
    stdoutWrite(`${configPath || getConfigPath(env, homeDir)}\n`);
    return 0;
  }

  if (sub === 'show') {
    const loaded = readConfig(commonOpts);
    const playbooks = loadRegisteredPlaybooks(commonOpts);
    stdoutWrite(
      `${JSON.stringify(
        {
          path: loaded.path,
          exists: loaded.exists,
          playbooksDir: playbooksDir || getPlaybooksDir(env, homeDir, configPath),
          registeredPlaybooks: Object.keys(playbooks),
          config: loaded.config,
        },
        null,
        2
      )}\n`
    );
    return 0;
  }

  if (sub === 'read-form') {
    const form = readConfigForm({
      ...commonOpts,
      includeSchema: Boolean(parsed.flags.schema),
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
    } else {
      if (parsed.flags['default-playbook'] !== undefined)
        payload.defaultPlaybook = parsed.flags['default-playbook'];
      if (parsed.flags['default-platform'] !== undefined)
        payload.defaultPlatform = parsed.flags['default-platform'];
      if (parsed.flags['system-prompt'] !== undefined)
        payload.systemPrompt = parsed.flags['system-prompt'];
      if (parsed.flags['prompt-files'] !== undefined)
        payload.promptFiles = parsed.flags['prompt-files'];
      if (parsed.flags['orchestrate-cases'] !== undefined)
        payload.orchestrateCases = parsed.flags['orchestrate-cases'];
      if (parsed.flags['default-timeout-minutes'] !== undefined)
        payload.defaultTimeoutMinutes = parsed.flags['default-timeout-minutes'];
    }
    const saved = writeConfigForm(payload, commonOpts);
    stdoutWrite(`${JSON.stringify({ ok: true, path: saved.path, config: saved.config }, null, 2)}\n`);
    return 0;
  }

  stderrWrite(`未知的 config 子命令: "${sub}"\n`);
  return 1;
}

async function handleFollowUp(parsed, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));

  const threadId = pickNonEmptyString(parsed.flags.thread, parsed.flags['thread-id']);
  const message = pickNonEmptyString(parsed.flags.message, parsed.flags.prompt, env.TMIND_INPUT);
  const treeFile = pickNonEmptyString(parsed.flags['tree-file'], env.T3_AUTOTEST_TREE_FILE);
  const cwd = path.resolve(pickNonEmptyString(parsed.flags.cwd, process.cwd()));

  if (!threadId) {
    stderrWrite('缺少 --thread <threadId> 参数\n');
    return 1;
  }
  if (!message) {
    stderrWrite('缺少 --message <text> 参数\n');
    return 1;
  }

  const prompt = buildFollowUpPrompt({ message, treeViewFile: treeFile });
  const timeoutMinutes = Number(parsed.flags['timeout-minutes']);
  const timeoutMs =
    Number.isFinite(timeoutMinutes) && timeoutMinutes > 0
      ? Math.round(timeoutMinutes * 60 * 1000)
      : 0;

  stderrWrite(`[t3-autotest] 向 T3 会话 ${threadId} 发送追问...\n`);
  const res = await invokeAgentCliT3(
    {
      action: 'send',
      cwd,
      threadId,
      prompt,
      timeoutMs,
    },
    deps
  );

  if (treeFile) {
    applyCaseResultFallback(treeFile, res.reply, null, fsImpl);
  }

  const treeStats = treeFile ? summarizeTree(treeFile, fsImpl) : null;
  writeTmindContext(
    {
      t3ThreadId: res.threadId || threadId,
      ...(res.threadLink ? { t3ThreadLink: res.threadLink } : {}),
      ...(treeFile ? { treeViewFile: treeFile } : {}),
    },
    { env, fs: fsImpl }
  );

  const output = {
    ok: res.ok,
    status: res.waitingForInput ? 'waiting' : res.ok ? 'passed' : 'failed',
    t3ThreadId: res.threadId || threadId,
    t3ThreadLink: res.threadLink,
    ...(treeFile ? { treeViewFile: treeFile } : {}),
    ...(treeStats?.found ? { treeStats } : {}),
    reply: res.reply,
    ...(res.error ? { error: res.error } : {}),
  };

  stdoutWrite(`${JSON.stringify(output, null, 2)}\n`);
  return res.exitCode;
}

async function handleRun(parsed, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const homeDir = deps.homeDir || os.homedir();
  const configPath = deps.configPath || '';
  const playbooksDir = deps.playbooksDir || '';
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));
  const commonOpts = { env, homeDir, configPath, playbooksDir, fs: fsImpl };

  const { config } = readConfig(commonOpts);
  const playbooks = loadRegisteredPlaybooks(commonOpts);

  let playbookSelection;
  try {
    playbookSelection = resolvePlaybookSelection(parsed.flags.playbook, config, playbooks);
  } catch (err) {
    stderrWrite(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const cwd = path.resolve(pickNonEmptyString(parsed.flags.cwd, process.cwd()));
  const device = pickNonEmptyString(parsed.flags.device);
  const h5Url = pickNonEmptyString(parsed.flags['h5-url']);
  const metroPort = pickNonEmptyString(parsed.flags['metro-port']);

  let platform = normalizePlatform(parsed.flags.platform, '');
  if (!platform || platform === 'auto') {
    const inferred = inferPlatformFromDeviceId(device);
    if (inferred) {
      platform = inferred;
    } else if (
      !device &&
      (h5Url || /^https?:\/\//i.test(String(parsed.flags.target || '').trim()))
    ) {
      platform = 'web';
    } else if (config.defaultPlatform && config.defaultPlatform !== 'auto') {
      platform = config.defaultPlatform;
    } else {
      platform = 'auto';
    }
  }

  const playbookDefaultTarget =
    playbookSelection.playbook?.defaultTargets?.[platform] || '';
  const target = pickNonEmptyString(
    parsed.flags.target,
    platform === 'web' ? h5Url : '',
    playbookDefaultTarget
  );

  const runId = `run-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto
    .randomBytes(2)
    .toString('hex')}`;
  const runDir = parsed.flags['run-dir']
    ? path.resolve(expandHome(parsed.flags['run-dir'], homeDir))
    : path.join(cwd, '.t3-autotest', 'runs', runId);

  const sourceTreeFile = pickNonEmptyString(
    parsed.flags['tree-file'],
    env.T3_AUTOTEST_TREE_FILE
  );
  let activeTreeFile = sourceTreeFile;
  if (sourceTreeFile && !parsed.flags['dry-run'] && !parsed.flags['no-isolate-tree']) {
    const isolated = prepareIsolatedRunTree(sourceTreeFile, runDir, fsImpl);
    if (isolated) {
      activeTreeFile = isolated;
    }
  }

  if (activeTreeFile) {
    writeTmindContext({ treeViewFile: activeTreeFile }, { env, fs: fsImpl });
  }

  const treeSummary = activeTreeFile ? summarizeSelectedTree(activeTreeFile, fsImpl) : null;
  const casesText = pickNonEmptyString(parsed.flags.cases);
  const casesFile = pickNonEmptyString(parsed.flags['cases-file']);
  const casesFileContent = readOptionalFile(casesFile, cwd, fsImpl);
  const parentOutputText = readOptionalFile(parsed.flags['parent-output-file'], cwd, fsImpl);
  const envNotes = pickNonEmptyString(parsed.flags['env-notes']);
  const extraPrompt = pickNonEmptyString(parsed.flags['extra-prompt']);
  const promptFile = pickNonEmptyString(parsed.flags['prompt-file']);

  const orchestrateCases = parsed.flags['no-orchestrate-cases']
    ? false
    : parsed.flags['orchestrate-cases']
      ? true
      : config.orchestrateCases !== false;

  const pauseForChat = Boolean(parsed.flags['pause-for-chat']);
  const autoOpen = Boolean(parsed.flags['auto-open'] || parsed.flags.open);
  const timeoutMinutesRaw = Number(parsed.flags['timeout-minutes']);
  const timeoutMinutes =
    Number.isFinite(timeoutMinutesRaw) && timeoutMinutesRaw > 0
      ? timeoutMinutesRaw
      : config.defaultTimeoutMinutes || DEFAULT_CONFIG.defaultTimeoutMinutes;
  const timeoutMs = Math.round(timeoutMinutes * 60 * 1000);

  const selectedCases = treeSummary?.found ? treeSummary.cases : [];
  const useOrchestratedTurns =
    !pauseForChat && orchestrateCases && selectedCases.length > 1;
  const allCaseTitles = selectedCases.map((c) => c.title);

  const title = pickNonEmptyString(
    parsed.flags.title,
    `T3 自动化测试 · ${playbookSelection.playbook?.name || path.basename(cwd)}${platform !== 'auto' ? ` (${platform})` : ''}`
  );

  const initialPrompt = buildInitialTestPrompt(
    {
      cwd,
      platform,
      device,
      target,
      metroPort,
      h5Url,
      runDir,
      envNotes,
      playbook: playbookSelection.playbook,
      globalSystemPrompt: config.systemPrompt,
      globalPromptFiles: config.promptFiles,
      extraPrompt,
      promptFile,
      treeViewFile: activeTreeFile,
      treeSummary,
      activeCase: useOrchestratedTurns ? selectedCases[0] : null,
      caseIndex: 0,
      totalCases: selectedCases.length,
      allCaseTitles,
      casesText,
      casesFile,
      casesFileContent,
      parentOutputText,
    },
    { fs: fsImpl }
  );

  if (parsed.flags['dry-run']) {
    const preview = {
      ok: true,
      dryRun: true,
      status: 'dry-run',
      cwd,
      platform,
      device,
      target,
      playbook: playbookSelection.id,
      title,
      orchestrateCases: useOrchestratedTurns,
      caseCount: selectedCases.length,
      treeViewFile: activeTreeFile,
      promptLength: initialPrompt.length,
      prompt: initialPrompt,
    };
    stdoutWrite(`${JSON.stringify(preview, null, 2)}\n`);
    return 0;
  }

  writeTmindContext(
    {
      platform,
      ...(device ? { device } : {}),
      ...(playbookSelection.id ? { t3AutotestPlaybook: playbookSelection.id } : {}),
      ...(activeTreeFile ? { treeViewFile: activeTreeFile } : {}),
    },
    { env, fs: fsImpl }
  );

  stderrWrite(
    `[t3-autotest] 启动 T3 Code 自动化测试会话（platform=${platform}${device ? `, device=${device}` : ''}${playbookSelection.id ? `, playbook=${playbookSelection.id}` : ''}）...\n`
  );

  const firstRes = await invokeAgentCliT3(
    {
      action: pauseForChat ? 'create' : 'start',
      cwd,
      prompt: initialPrompt,
      title,
      threadId: pickNonEmptyString(parsed.flags.thread),
      profile: pickNonEmptyString(parsed.flags['ai-profile']),
      model: pickNonEmptyString(parsed.flags['ai-model']),
      timeoutMs,
      pauseForChat,
      autoOpen,
    },
    deps
  );

  let threadId = firstRes.threadId;
  let threadLink = firstRes.threadLink;
  let threadTitle = firstRes.threadTitle || title;
  let lastReply = firstRes.reply;
  let lastExitCode = firstRes.exitCode;
  let lastError = firstRes.error;
  let waitingForInput = firstRes.waitingForInput;

  if (threadId || threadLink) {
    writeTmindContext(
      {
        ...(threadId ? { t3ThreadId: threadId } : {}),
        ...(threadLink ? { t3ThreadLink: threadLink } : {}),
        ...(threadTitle ? { t3ThreadTitle: threadTitle } : {}),
      },
      { env, fs: fsImpl }
    );
  }

  if (activeTreeFile && !pauseForChat) {
    applyCaseResultFallback(
      activeTreeFile,
      firstRes.reply,
      useOrchestratedTurns ? selectedCases[0] : null,
      fsImpl
    );
  }

  // Multi-case sequential orchestration in the same T3 Code thread
  if (useOrchestratedTurns && firstRes.ok && !waitingForInput && threadId) {
    for (let i = 1; i < selectedCases.length; i++) {
      const nextCase = selectedCases[i];
      stderrWrite(
        `[t3-autotest] 推进场景 ${i + 1}/${selectedCases.length}: ${nextCase.title}...\n`
      );
      const contPrompt = buildCaseContinuePrompt({
        activeCase: nextCase,
        caseIndex: i,
        totalCases: selectedCases.length,
        treeViewFile: activeTreeFile,
        platform,
        device,
      });
      const stepRes = await invokeAgentCliT3(
        {
          action: 'send',
          cwd,
          threadId,
          prompt: contPrompt,
          timeoutMs,
        },
        deps
      );
      if (stepRes.threadLink) threadLink = stepRes.threadLink;
      lastReply = stepRes.reply || lastReply;
      lastExitCode = stepRes.exitCode;
      lastError = stepRes.error;
      waitingForInput = stepRes.waitingForInput;
      if (activeTreeFile) {
        applyCaseResultFallback(activeTreeFile, stepRes.reply, nextCase, fsImpl);
      }
      if (!stepRes.ok || waitingForInput) {
        break;
      }
    }

    if (lastExitCode === 0 && !waitingForInput) {
      const progressStats = activeTreeFile ? summarizeTree(activeTreeFile, fsImpl) : null;
      stderrWrite(`[t3-autotest] 全部场景执行完成，发起统一收尾...\n`);
      const finalRes = await invokeAgentCliT3(
        {
          action: 'send',
          cwd,
          threadId,
          prompt: buildFinalizePrompt({
            treeViewFile: activeTreeFile,
            progressStats,
          }),
          timeoutMs,
        },
        deps
      );
      if (finalRes.threadLink) threadLink = finalRes.threadLink;
      if (finalRes.reply) lastReply = finalRes.reply;
      if (finalRes.exitCode !== 0) {
        lastExitCode = finalRes.exitCode;
        lastError = finalRes.error;
        waitingForInput = finalRes.waitingForInput;
      }
    }
  }

  const treeStats = activeTreeFile ? summarizeTree(activeTreeFile, fsImpl) : null;
  const hasTreeFailure = Boolean(
    treeStats?.found && (treeStats.failed > 0 || treeStats.blocked > 0)
  );
  const status = waitingForInput
    ? 'waiting'
    : lastExitCode !== 0
      ? 'failed'
      : hasTreeFailure
        ? 'failed'
        : 'passed';

  const summary = {
    ok: status === 'passed',
    status,
    summary: treeStats?.found
      ? `${threadTitle}（${treeStats.passed}/${treeStats.total} 通过${treeStats.failed ? ` · ${treeStats.failed} 失败` : ''}${treeStats.blocked ? ` · ${treeStats.blocked} 阻塞` : ''}）`
      : threadTitle,
    cwd,
    platform,
    device,
    target,
    playbook: playbookSelection.id,
    t3ThreadId: threadId,
    t3ThreadLink: threadLink,
    t3ThreadTitle: threadTitle,
    ...(activeTreeFile ? { treeViewFile: activeTreeFile } : {}),
    ...(treeStats?.found ? { treeStats } : {}),
    reply: lastReply,
    ...(lastError ? { error: lastError } : {}),
  };

  const reportPath = writeRunReport(runDir, summary, fsImpl);
  if (reportPath) {
    summary.reportPath = reportPath;
  }

  writeTmindContext(
    {
      platform,
      ...(device ? { device } : {}),
      ...(threadId ? { t3ThreadId: threadId } : {}),
      ...(threadLink ? { t3ThreadLink: threadLink } : {}),
      ...(threadTitle ? { t3ThreadTitle: threadTitle } : {}),
      ...(activeTreeFile ? { treeViewFile: activeTreeFile } : {}),
      t3AutotestStatus: status,
      ...(playbookSelection.id ? { t3AutotestPlaybook: playbookSelection.id } : {}),
      ...(reportPath ? { t3AutotestReportPath: reportPath } : {}),
    },
    { env, fs: fsImpl }
  );

  stdoutWrite(`${JSON.stringify(summary, null, 2)}\n`);
  if (waitingForInput) return 2;
  if (lastExitCode !== 0) return lastExitCode;
  return hasTreeFailure ? 1 : 0;
}

export async function main(argv, deps = {}) {
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));
  const parsed = parseArgs(argv);

  switch (parsed.command) {
    case 'help':
      stdoutWrite(formatHelp());
      return 0;
    case 'devices':
      return handleDevices(parsed, deps);
    case 'playbooks':
      return handlePlaybooks(parsed, deps);
    case 'tree':
      return handleTree(parsed, deps);
    case 'config':
      return handleConfig(parsed, deps);
    case 'follow-up':
      return handleFollowUp(parsed, deps);
    case 'run':
      return handleRun(parsed, deps);
    default:
      stderrWrite(`未知命令: "${parsed.command}"\n\n${formatHelp()}`);
      return 1;
  }
}
