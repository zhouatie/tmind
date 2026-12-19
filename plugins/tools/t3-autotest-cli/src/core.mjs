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
  getKnowledgeDir,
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
  CATEGORY_LABELS,
  appendInboxRecords,
  applyKnowledgeConfigTableEdits,
  applyKnowledgeFeedback,
  approveKnowledge,
  buildKnowledgeConfigTable,
  distillKnowledge,
  extractLearningsFromReplies,
  formatKnowledgeForPrompt,
  listKnowledge,
  listKnowledgeScopes,
  normalizeKnowledgeMode,
  promoteKnowledge,
  pruneKnowledge,
  rejectKnowledge,
  resolveKnowledgeScope,
} from './knowledge.mjs';
import {
  formatDeviceOptions,
  inferPlatformFromDeviceId,
  listAvailableDevices,
} from './devices.mjs';
import {
  applyCaseResultFallback,
  finalizeCaseTreeState,
  markTreeCaseStarted,
  markTreeNode,
  markTreeNodesBatch,
  prepareIsolatedRunTree,
  readTreeFile,
  resetTreeStatuses,
  summarizeCaseScope,
  summarizeSelectedTree,
  summarizeTree,
} from './tree.mjs';
import {
  buildCaseContinuePrompt,
  buildFinalizePrompt,
  buildFollowUpPrompt,
  buildInitialTestPrompt,
} from './prompt.mjs';
import {
  acquireFromDevicePool,
  buildWorkerExternalLinks,
  formatSlotLabel,
  parseLeasedDevicesJson,
  releaseDevicePoolLease,
  releaseExternalDeviceSessions,
  runParallelCasePool,
  selectInheritedDeviceSlots,
  splitDeviceSpecs,
} from './parallel.mjs';
import {
  aggregateTokenUsageEntries,
  formatShortModelName,
  formatTokenCount,
  matchTurnUsageToCases,
  readT3ThreadsTokenUsage,
} from './usage.mjs';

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
  t3-autotest-cli knowledge list [options]        查看自动沉淀的实操经验（~/.config/t3-autotest/knowledge）
  t3-autotest-cli knowledge record [options]      手动/外部（如监工）记录一条实操经验
  t3-autotest-cli knowledge distill [options]     将 inbox 候选经验精炼合并到 learned 知识库
  t3-autotest-cli knowledge approve [options]     批准 suggest 模式下的待审核经验生效
  t3-autotest-cli knowledge reject [options]      丢弃待审核经验
  t3-autotest-cli knowledge promote [options]     将高频稳定经验晋升到静态领域提示词包
  t3-autotest-cli knowledge prune [options]       清理指定 ID、已归档或全部经验
  t3-autotest-cli tree mark [options]             实时更新导图节点状态
  t3-autotest-cli tree mark-batch [options]       批量更新导图节点状态
  t3-autotest-cli tree reset --file <path>        重置导图节点状态
  t3-autotest-cli tree summary --file <path>      输出导图统计摘要
  t3-autotest-cli config <path|show|read-form|write-form> [options]

run 常用选项:
  --cwd, -C <dir>                 工作目录（默认当前目录）
  --platform <auto|ios|android|web>
                                  目标平台（默认跟随全局配置或自动推断）
  --device-mode <inherit|auto|manual>
                                  设备分配策略（inherit 继承上游/单机；auto 自动分配空闲池；manual 手动多选）
  --device <id>                   单个目标设备 / 模拟器 UDID 或复合键
  --devices <k1,k2,...>           并行多设备列表（逗号分隔，如 local/UDID1,macmini/UDID2）
  --concurrency <n>               自动分配空闲设备并发数（默认 1）
  --allow-physical                自动分配时允许使用真机
  --account-mode <auto|shared|isolated>
                                  并行测试账号模式（默认 auto）
  --lease-id <id>                 继承上游设备租约 ID（不重复申请也不提前释放）
  --leased-devices-json <json>    继承上游已租借设备明细 JSON 数组
  --no-retry-flaky                关闭并行失败用例换设备自动复跑
  --target <app-or-url>           目标应用包名 / Bundle ID / 深链 / Web URL
  --metro-port <port>             可选：本地 Metro 端口（供 RN 热重载复用）
  --h5-url <url>                  可选：本地 H5 地址
  --cases <text>                  用例清单与验收条件
  --cases-file <file>             用例文件路径
  --env-notes <text>              账号、路由与环境前置说明
  --parent-output-file <file>     上游节点输出文件
  --tree-file <file>              实时进度导图文件路径（treeViewFile）
  --playbook <id|none>            领域提示词包 ID（留空跟随全局默认；none 表示纯通用模式）
  --knowledge-mode <auto|suggest|off>
                                  实操经验自主沉淀模式（留空跟随全局配置）
  --no-learn                      本次运行关闭经验读取与自主沉淀
  --extra-prompt <text>           本次运行附加底层提示词
  --prompt-file <file>            本次运行附加提示词文件
  --title <text>                  自定义 T3 会话标题
  --thread <id>                   复用已有 T3 Thread ID 继续执行
  --ai-profile <profile>          agent-cli 模型档位（默认 coding）
  --ai-model <model>              显式指定 T3 模型
  --timeout-minutes <n>           单次超时分钟数（默认跟随全局配置，60）
  --case-timeout-minutes <n>      多场景逐条/并行执行时单个场景的超时分钟数（默认 12，0 表示与 --timeout-minutes 一致）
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
    if (opts.activeChildren instanceof Set) {
      opts.activeChildren.add(child);
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timer = null;

    const cleanupChildTracking = () => {
      if (timer) clearTimeout(timer);
      if (opts.activeChildren instanceof Set) {
        opts.activeChildren.delete(child);
      }
    };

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
      cleanupChildTracking();
      resolve({ code: 127, stdout, stderr: err.message, timedOut });
    });

    child.on('close', (code) => {
      cleanupChildTracking();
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
      ['run', 'follow-up', 'devices', 'playbooks', 'knowledge', 'tree', 'config', 'help'].includes(
        first
      )
    ) {
      command = first;
      idx = 1;
      if (
        ['playbooks', 'knowledge', 'tree', 'config'].includes(command) &&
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
    'allow-physical',
    'retry-flaky',
    'no-retry-flaky',
    'no-finalize-close',
    'no-learn',
    'no-ai',
    'distill',
    'all',
    'archived',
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
  if (typeof deps.isAborted === 'function' && deps.isAborted()) {
    return {
      ok: false,
      aborted: true,
      exitCode: 143,
      waitingForInput: false,
      threadId,
      threadLink: '',
      threadTitle: title,
      reply: '',
      error: '已收到停止信号，取消新会话派发',
      raw: null,
    };
  }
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
    activeChildren: deps.activeChildren,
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

export function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '-';
  if (ms === 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${mins}m ${secs}s`;
  return `${mins}m ${secs}s`;
}

function formatPercent(partMs, totalMs) {
  if (
    typeof partMs !== 'number' ||
    typeof totalMs !== 'number' ||
    !Number.isFinite(partMs) ||
    !Number.isFinite(totalMs) ||
    totalMs <= 0
  ) {
    return '-';
  }
  return `${Math.round((Math.max(0, partMs) / totalMs) * 100)}%`;
}

function formatClockTime(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function escapeMdCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim() || '-';
}

function findTreeCaseStatus(filePath, caseId, fsImpl = fs) {
  if (!filePath || !caseId) return '';
  const doc = readTreeFile(filePath, fsImpl);
  if (!doc?.root) return '';
  const stack = [doc.root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur) continue;
    if (cur.id === caseId) return String(cur.status || '');
    if (Array.isArray(cur.children)) {
      for (const child of cur.children) stack.push(child);
    }
  }
  return '';
}

export function buildRunReportMarkdown(summary) {
  const timing = summary.timing || null;
  const totalMs =
    typeof timing?.totalMs === 'number'
      ? timing.totalMs
      : typeof summary.durationMs === 'number'
        ? summary.durationMs
        : null;
  const timeWindow =
    timing?.startedAt && timing?.endedAt
      ? `（${formatClockTime(timing.startedAt)} → ${formatClockTime(timing.endedAt)}）`
      : '';

  let knowledgeLine = '';
  if (summary.knowledge && summary.knowledge.mode !== 'off') {
    const k = summary.knowledge;
    const parts = [`领域 \`${k.scope}\` (${k.mode})`];
    if (k.injectedCount > 0) parts.push(`注入 ${k.injectedCount} 条`);
    if (k.addedCount > 0) parts.push(`新增 ${k.addedCount} 条`);
    if (k.mergedCount > 0) parts.push(`合并 ${k.mergedCount} 条`);
    if (k.usedCount > 0) parts.push(`命中 ${k.usedCount} 条`);
    if (k.invalidatedCount > 0) parts.push(`失效反馈 ${k.invalidatedCount} 条`);
    if (k.pendingTotal > 0) parts.push(`待审核 ${k.pendingTotal} 条`);
    knowledgeLine = `- **经验沉淀**: ${parts.join(' · ')}`;
  }

  let tokenHeaderLine = '';
  if (summary.tokenUsage && typeof summary.tokenUsage.totalTokens === 'number') {
    const tu = summary.tokenUsage;
    const detailParts = [
      `输入 ${formatTokenCount(tu.inputTokens)}`,
      tu.cachedInputTokens > 0
        ? `缓存命中 ${formatTokenCount(tu.cachedInputTokens)} / ${tu.cacheHitRate ?? 0}%`
        : '',
      tu.cacheCreationTokens > 0
        ? `缓存写入 ${formatTokenCount(tu.cacheCreationTokens)}`
        : '',
      `新输入 ${formatTokenCount(tu.uncachedInputTokens ?? Math.max(0, tu.inputTokens - (tu.cachedInputTokens || 0)))}`,
      `输出 ${formatTokenCount(tu.outputTokens)}`,
    ].filter(Boolean);
    const metaParts = [
      tu.peakContextTokens > 0 ? `峰值上下文 ${formatTokenCount(tu.peakContextTokens)}` : '',
      tu.model ? `模型 \`${formatShortModelName(tu.model)}\`` : '',
    ].filter(Boolean);
    tokenHeaderLine = `- **Token 消耗**: ${formatTokenCount(tu.totalTokens)}（${detailParts.join('，')}）${
      metaParts.length > 0 ? ` · ${metaParts.join(' · ')}` : ''
    }`;
  }

  const lines = [
    `# T3 自动化测试报告`,
    '',
    `- **状态**: ${summary.status}`,
    totalMs !== null ? `- **总耗时**: ${formatDuration(totalMs)}${timeWindow}` : '',
    tokenHeaderLine,
    `- **平台**: ${summary.platform}`,
    summary.device ? `- **设备**: ${summary.device}` : '',
    summary.parallel && Array.isArray(summary.workers)
      ? `- **并行设备数**: ${summary.workers.length} 台`
      : '',
    summary.target ? `- **目标**: ${summary.target}` : '',
    summary.playbook ? `- **领域提示词包**: ${summary.playbook}` : '',
    summary.t3ThreadId ? `- **T3 Thread ID**: ${summary.t3ThreadId}` : '',
    summary.t3ThreadLink ? `- **T3 会话链接**: ${summary.t3ThreadLink}` : '',
    summary.treeStats?.found
      ? `- **导图进度**: ${summary.treeStats.passed}/${summary.treeStats.total} 通过 · ${summary.treeStats.failed} 失败 · ${summary.treeStats.blocked} 阻塞 · ${summary.treeStats.pending} 未执行`
      : '',
    knowledgeLine,
  ].filter((line) => line !== '');

  if (timing && typeof timing.totalMs === 'number') {
    const workers = Array.isArray(summary.workers) ? summary.workers : [];
    const activeWorkers = workers.filter((w) => typeof w.activeDurationMs === 'number');
    const bottleneckWorker =
      activeWorkers.length > 0
        ? activeWorkers.reduce((a, b) => (b.activeDurationMs > a.activeDurationMs ? b : a))
        : null;
    const execNote = summary.parallel
      ? `${workers.length} 台并行${bottleneckWorker ? `，瓶颈设备：${bottleneckWorker.deviceLabel || bottleneckWorker.slotKey}` : ''}`
      : Array.isArray(timing.cases) && timing.cases.length > 1
        ? `单机顺序执行 ${timing.cases.length} 个场景`
        : '单机执行';

    const phases = [
      {
        name: '前置准备（导图/设备租借）',
        ms: timing.setupMs || 0,
        note: '读取配置、隔离导图与设备槽位准备',
      },
      {
        name: summary.parallel ? '用例执行（并行墙钟）' : '用例执行',
        ms: timing.casesWallMs || 0,
        note: execNote,
      },
      ...(timing.finalizeMs > 0
        ? [
            {
              name: '统一收尾（关闭设备会话）',
              ms: timing.finalizeMs,
              note: '释放设备面板占用与收尾汇总',
            },
          ]
        : []),
      ...(timing.knowledgeMs > 0
        ? [
            {
              name: '经验沉淀（AI 提炼入库）',
              ms: timing.knowledgeMs,
              note: summary.knowledge?.scope ? `领域 ${summary.knowledge.scope}` : '提炼可复用经验',
            },
          ]
        : []),
    ];

    lines.push('', '## 耗时拆解', '');
    lines.push('| 阶段 | 耗时 | 占比 | 说明 |');
    lines.push('| :--- | :--- | :--- | :--- |');
    for (const p of phases) {
      lines.push(
        `| ${p.name} | ${formatDuration(p.ms)} | ${formatPercent(p.ms, timing.totalMs)} | ${escapeMdCell(p.note)} |`
      );
    }
    lines.push(`| **合计** | **${formatDuration(timing.totalMs)}** | **100%** | |`);

    // Actionable optimization hints derived strictly from measured timing
    const hints = [];
    if (summary.parallel && activeWorkers.length > 1) {
      const fastestWorker = activeWorkers.reduce((a, b) =>
        b.activeDurationMs < a.activeDurationMs ? b : a
      );
      const maxIdleWorker = activeWorkers.reduce((a, b) =>
        (b.idleWaitMs || 0) > (a.idleWaitMs || 0) ? b : a
      );
      if (
        bottleneckWorker &&
        fastestWorker &&
        bottleneckWorker.slotKey !== fastestWorker.slotKey &&
        bottleneckWorker.activeDurationMs - fastestWorker.activeDurationMs >= 30_000
      ) {
        hints.push(
          `并行负载不均：最慢设备 **${bottleneckWorker.deviceLabel || bottleneckWorker.slotKey}** 实测耗时 ${formatDuration(bottleneckWorker.activeDurationMs)}，比最快设备 **${fastestWorker.deviceLabel || fastestWorker.slotKey}**（${formatDuration(fastestWorker.activeDurationMs)}）多耗时 ${formatDuration(bottleneckWorker.activeDurationMs - fastestWorker.activeDurationMs)}${
            (maxIdleWorker?.idleWaitMs || 0) >= 15_000
              ? `，最快设备空等同步屏障 ${formatDuration(maxIdleWorker.idleWaitMs)}`
              : ''
          }。`
        );
      }
    }
    const retriedCases = Array.isArray(timing.cases)
      ? timing.cases.filter((c) => Number(c.attempt) > 1)
      : [];
    if (retriedCases.length > 0) {
      const retryMs = retriedCases.reduce((sum, c) => sum + (c.durationMs || 0), 0);
      hints.push(`发生 ${retriedCases.length} 次换设备重试，额外耗时约 ${formatDuration(retryMs)}。`);
    }
    if ((timing.finalizeMs || 0) >= 15_000) {
      hints.push(`统一收尾阶段耗时 ${formatDuration(timing.finalizeMs)}（占总耗时 ${formatPercent(timing.finalizeMs, timing.totalMs)}）。`);
    }
    if ((timing.knowledgeMs || 0) >= 15_000) {
      hints.push(`AI 经验沉淀耗时 ${formatDuration(timing.knowledgeMs)}（占总耗时 ${formatPercent(timing.knowledgeMs, timing.totalMs)}）。`);
    }
    if (hints.length > 0) {
      lines.push('', '**耗时关注点（可优先优化）**');
      for (const h of hints) {
        lines.push(`- ${h}`);
      }
    }
  }

  if (Array.isArray(summary.workers) && summary.workers.length > 0) {
    const hasDetailedWorkerTiming = summary.workers.some(
      (w) => typeof w.activeDurationMs === 'number'
    );
    const hasWorkerTokens = summary.workers.some(
      (w) => typeof w.tokenUsage?.totalTokens === 'number'
    );
    lines.push('', '## 并行设备执行明细', '');
    if (hasDetailedWorkerTiming) {
      lines.push(
        hasWorkerTokens
          ? '| 设备 | 平台 | 场景通过 | 实际执行 | 等待同步 | 收尾耗时 | 总占用 | Token 消耗 | 状态 | T3 会话 |'
          : '| 设备 | 平台 | 场景通过 | 实际执行 | 等待同步 | 收尾耗时 | 总占用 | 状态 | T3 会话 |'
      );
      lines.push(
        hasWorkerTokens
          ? '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |'
          : '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |'
      );
      for (const w of summary.workers) {
        const activeStr = formatDuration(w.activeDurationMs);
        const idleStr = formatDuration(w.idleWaitMs ?? 0);
        const finalizeStr = formatDuration(w.finalizeDurationMs ?? 0);
        const totalStr = formatDuration(w.durationMs);
        const tokenStr =
          typeof w.tokenUsage?.totalTokens === 'number'
            ? formatTokenCount(w.tokenUsage.totalTokens)
            : '-';
        const linkCell = w.t3ThreadLink ? `[打开会话](${w.t3ThreadLink})` : w.t3ThreadId || '-';
        lines.push(
          hasWorkerTokens
            ? `| ${escapeMdCell(w.deviceLabel || w.slotKey)} | ${w.platform || '-'} | ${w.casesPassed}/${w.casesRun} | ${activeStr} | ${idleStr} | ${finalizeStr} | ${totalStr} | ${tokenStr} | ${w.status} | ${linkCell} |`
            : `| ${escapeMdCell(w.deviceLabel || w.slotKey)} | ${w.platform || '-'} | ${w.casesPassed}/${w.casesRun} | ${activeStr} | ${idleStr} | ${finalizeStr} | ${totalStr} | ${w.status} | ${linkCell} |`
        );
      }
    } else {
      lines.push(
        hasWorkerTokens
          ? '| 设备 | 平台 | 场景通过 | 耗时 | Token 消耗 | 状态 | T3 会话 |'
          : '| 设备 | 平台 | 场景通过 | 耗时 | 状态 | T3 会话 |'
      );
      lines.push(
        hasWorkerTokens
          ? '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |'
          : '| :--- | :--- | :--- | :--- | :--- | :--- |'
      );
      for (const w of summary.workers) {
        const sec = formatDuration(w.durationMs);
        const tokenStr =
          typeof w.tokenUsage?.totalTokens === 'number'
            ? formatTokenCount(w.tokenUsage.totalTokens)
            : '-';
        const linkCell = w.t3ThreadLink ? `[打开会话](${w.t3ThreadLink})` : w.t3ThreadId || '-';
        lines.push(
          hasWorkerTokens
            ? `| ${escapeMdCell(w.deviceLabel || w.slotKey)} | ${w.platform || '-'} | ${w.casesPassed}/${w.casesRun} | ${sec} | ${tokenStr} | ${w.status} | ${linkCell} |`
            : `| ${escapeMdCell(w.deviceLabel || w.slotKey)} | ${w.platform || '-'} | ${w.casesPassed}/${w.casesRun} | ${sec} | ${w.status} | ${linkCell} |`
        );
      }
    }
  }

  if (Array.isArray(timing?.cases) && timing.cases.length > 0) {
    const sortedCases = [...timing.cases].sort(
      (a, b) => (b.durationMs || 0) - (a.durationMs || 0)
    );
    const hasCaseTokens = sortedCases.some(
      (c) => typeof c.tokenUsage?.totalTokens === 'number'
    );
    lines.push('', '## 场景耗时明细（按耗时降序）', '');
    lines.push(
      hasCaseTokens
        ? '| 场景 | 执行设备 | 尝试 | 耗时 | 占执行阶段 | Token 消耗 | 状态 |'
        : '| 场景 | 执行设备 | 尝试 | 耗时 | 占执行阶段 | 状态 |'
    );
    lines.push(
      hasCaseTokens
        ? '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |'
        : '| :--- | :--- | :--- | :--- | :--- | :--- |'
    );
    for (const c of sortedCases) {
      const attemptLabel = Number(c.attempt) > 1 ? `第 ${c.attempt} 次(重试)` : '第 1 次';
      const tokenStr =
        typeof c.tokenUsage?.totalTokens === 'number'
          ? formatTokenCount(c.tokenUsage.totalTokens)
          : '-';
      lines.push(
        hasCaseTokens
          ? `| ${escapeMdCell(c.title || c.caseId)} | ${escapeMdCell(c.runner || c.platform || '-')} | ${attemptLabel} | ${formatDuration(c.durationMs)} | ${formatPercent(c.durationMs, timing.casesWallMs)} | ${tokenStr} | ${c.status || '-'} |`
          : `| ${escapeMdCell(c.title || c.caseId)} | ${escapeMdCell(c.runner || c.platform || '-')} | ${attemptLabel} | ${formatDuration(c.durationMs)} | ${formatPercent(c.durationMs, timing.casesWallMs)} | ${c.status || '-'} |`
      );
    }
  }

  if (summary.tokenUsage && typeof summary.tokenUsage.totalTokens === 'number') {
    const tu = summary.tokenUsage;
    const rows =
      Array.isArray(tu.breakdown) && tu.breakdown.length > 0
        ? tu.breakdown
        : [{ label: summary.device || summary.platform || '主会话', ...tu }];
    const hasCacheCreation =
      (tu.cacheCreationTokens || 0) > 0 ||
      rows.some((r) => (r.cacheCreationTokens || 0) > 0);

    lines.push('', '## Token 消耗明细', '');
    lines.push(
      hasCacheCreation
        ? '| 对象 / 环节 | 模型 | 轮次 | 总 Token | 总输入 | 缓存命中（命中率） | 缓存写入 | 非缓存输入 | 输出 | 峰值上下文 |'
        : '| 对象 / 环节 | 模型 | 轮次 | 总 Token | 总输入 | 缓存命中（命中率） | 非缓存输入 | 输出 | 峰值上下文 |'
    );
    lines.push(
      hasCacheCreation
        ? '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |'
        : '| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |'
    );
    const formatCacheCell = (item) => {
      const cached = item.cachedInputTokens || 0;
      if (cached <= 0) return '0';
      const rate =
        typeof item.cacheHitRate === 'number'
          ? item.cacheHitRate
          : item.inputTokens > 0
            ? Number(((cached / item.inputTokens) * 100).toFixed(1))
            : 0;
      return `${formatTokenCount(cached)} (${rate}%)`;
    };
    const formatPeakCell = (item) =>
      item.peakContextTokens > 0 ? formatTokenCount(item.peakContextTokens) : '-';

    for (const r of rows) {
      const uncached =
        typeof r.uncachedInputTokens === 'number'
          ? r.uncachedInputTokens
          : Math.max(0, (r.inputTokens || 0) - (r.cachedInputTokens || 0));
      lines.push(
        hasCacheCreation
          ? `| ${escapeMdCell(r.label)} | ${escapeMdCell(formatShortModelName(r.model))} | ${r.turns ?? '-'} | ${formatTokenCount(r.totalTokens)} | ${formatTokenCount(r.inputTokens)} | ${formatCacheCell(r)} | ${formatTokenCount(r.cacheCreationTokens || 0)} | ${formatTokenCount(uncached)} | ${formatTokenCount(r.outputTokens)} | ${formatPeakCell(r)} |`
          : `| ${escapeMdCell(r.label)} | ${escapeMdCell(formatShortModelName(r.model))} | ${r.turns ?? '-'} | ${formatTokenCount(r.totalTokens)} | ${formatTokenCount(r.inputTokens)} | ${formatCacheCell(r)} | ${formatTokenCount(uncached)} | ${formatTokenCount(r.outputTokens)} | ${formatPeakCell(r)} |`
      );
    }

    if (rows.length > 1) {
      const totalUncached =
        typeof tu.uncachedInputTokens === 'number'
          ? tu.uncachedInputTokens
          : Math.max(0, (tu.inputTokens || 0) - (tu.cachedInputTokens || 0));
      lines.push(
        hasCacheCreation
          ? `| **合计** | | **${tu.turns ?? '-'}** | **${formatTokenCount(tu.totalTokens)}** | **${formatTokenCount(tu.inputTokens)}** | **${formatCacheCell(tu)}** | **${formatTokenCount(tu.cacheCreationTokens || 0)}** | **${formatTokenCount(totalUncached)}** | **${formatTokenCount(tu.outputTokens)}** | **${formatPeakCell(tu)}** |`
          : `| **合计** | | **${tu.turns ?? '-'}** | **${formatTokenCount(tu.totalTokens)}** | **${formatTokenCount(tu.inputTokens)}** | **${formatCacheCell(tu)}** | **${formatTokenCount(totalUncached)}** | **${formatTokenCount(tu.outputTokens)}** | **${formatPeakCell(tu)}** |`
      );
    }

    const tokenHints = [];
    if ((tu.peakContextTokens || 0) >= 60_000) {
      tokenHints.push(
        `单会话峰值上下文达 ${formatTokenCount(tu.peakContextTokens)}，高频截屏或大段 snapshot 输出会推高每轮上下文体积与延迟，建议减少重复截屏/精简输出。`
      );
    }
    if ((tu.inputTokens || 0) >= 50_000 && (tu.cacheHitRate ?? 100) < 50) {
      tokenHints.push(
        `缓存命中率偏低（${tu.cacheHitRate}%），请检查是否频繁切换会话或修改前置提示词导致前缀缓存失效。`
      );
    }
    const heaviestRow = rows.reduce((a, b) =>
      (b.totalTokens || 0) > (a?.totalTokens || 0) ? b : a
    , null);
    if (rows.length > 1 && heaviestRow && (heaviestRow.totalTokens || 0) >= 1_000_000) {
      tokenHints.push(
        `消耗最高对象为 **${heaviestRow.label}**（${formatTokenCount(heaviestRow.totalTokens)}，占总消耗 ${formatPercent(heaviestRow.totalTokens, tu.totalTokens)}）。`
      );
    }
    if (tokenHints.length > 0) {
      lines.push('', '**Token 关注点**');
      for (const h of tokenHints) {
        lines.push(`- ${h}`);
      }
    }
  }

  if (summary.knowledge && summary.knowledge.mode !== 'off') {
    const k = summary.knowledge;
    const addedItems = Array.isArray(k.addedItems) ? k.addedItems : [];
    const mergedItems = Array.isArray(k.mergedItems) ? k.mergedItems : [];
    const usedItems = Array.isArray(k.usedItems) ? k.usedItems : [];
    const invalidatedItems = Array.isArray(k.invalidatedItems) ? k.invalidatedItems : [];
    const invalidatedArchivedIds = new Set(
      invalidatedItems.filter((it) => it?.archived).map((it) => it.id)
    );
    const extraArchivedItems = (Array.isArray(k.archivedItems) ? k.archivedItems : []).filter(
      (it) => it && !invalidatedArchivedIds.has(it.id)
    );
    const hasDetails =
      addedItems.length > 0 ||
      mergedItems.length > 0 ||
      usedItems.length > 0 ||
      invalidatedItems.length > 0 ||
      extraArchivedItems.length > 0;

    if (hasDetails) {
      const formatScopeTag = (it) => {
        const plat = it.platform || 'all';
        const cat = CATEGORY_LABELS[it.category] || it.category || '通用';
        return `${plat} / ${cat}`;
      };
      const archiveReasonLabel = (reason) => {
        if (reason === 'fail_threshold') return '连续失效自动归档';
        if (reason === 'budget_overflow') return '超出容量上限按分值归档';
        if (reason === 'ai_archive') return 'AI 精炼判定过时归档';
        return '已归档';
      };

      lines.push('', '## 经验沉淀明细', '');
      if (k.learnedMdPath) {
        lines.push(`- **知识库文件**: \`${k.learnedMdPath}\``);
      }
      if (k.mode === 'suggest' && addedItems.some((it) => it.status === 'pending')) {
        lines.push(
          `- **待审核提示**: 运行 \`t3-autotest-cli knowledge approve --scope ${k.scope} --all\` 生效`
        );
      }
      if (k.learnedMdPath || (k.mode === 'suggest' && addedItems.some((it) => it.status === 'pending'))) {
        lines.push('');
      }
      lines.push('| 变更类型 | ID | 平台 / 分类 | 触发场景 | 解法 / 变更说明 |');
      lines.push('| :--- | :--- | :--- | :--- | :--- |');

      for (const it of addedItems) {
        const changeType = it.status === 'pending' ? '新增（待审核）' : '新增';
        lines.push(
          `| ${changeType} | ${escapeMdCell(it.id)} | ${escapeMdCell(formatScopeTag(it))} | ${escapeMdCell(it.trigger)} | ${escapeMdCell(it.workaround)} |`
        );
      }
      for (const it of mergedItems) {
        const triggerCell =
          it.prevTrigger && it.prevTrigger !== it.trigger
            ? `${it.trigger}（原：${it.prevTrigger}）`
            : it.trigger;
        const metaParts = [`命中 ${it.hits || 1} 次`];
        if (it.prevStatus === 'pending' && it.status === 'active') {
          metaParts.push('已转为生效');
        }
        const workaroundCell =
          it.prevWorkaround && it.prevWorkaround !== it.workaround
            ? `${it.workaround}（原：${it.prevWorkaround}；${metaParts.join('，')}）`
            : `${it.workaround}（${metaParts.join('，')}）`;
        lines.push(
          `| 更新合并 | ${escapeMdCell(it.id)} | ${escapeMdCell(formatScopeTag(it))} | ${escapeMdCell(triggerCell)} | ${escapeMdCell(workaroundCell)} |`
        );
      }
      for (const it of usedItems) {
        lines.push(
          `| 命中复用 | ${escapeMdCell(it.id)} | ${escapeMdCell(formatScopeTag(it))} | ${escapeMdCell(it.trigger)} | ${escapeMdCell(`${it.workaround}（累计命中 ${it.hits || 1} 次）`)} |`
        );
      }
      for (const it of invalidatedItems) {
        const changeType = it.archived ? '失效归档' : '失效反馈';
        const detail = `${it.workaround}（失效 ${it.failCount || 1} 次，置信度 ${it.confidence ?? '-'}）`;
        lines.push(
          `| ${changeType} | ${escapeMdCell(it.id)} | ${escapeMdCell(formatScopeTag(it))} | ${escapeMdCell(it.trigger)} | ${escapeMdCell(detail)} |`
        );
      }
      for (const it of extraArchivedItems) {
        const detail = `${it.workaround}（${archiveReasonLabel(it.reason)}）`;
        lines.push(
          `| 自动归档 | ${escapeMdCell(it.id)} | ${escapeMdCell(formatScopeTag(it))} | ${escapeMdCell(it.trigger)} | ${escapeMdCell(detail)} |`
        );
      }
    }
  }

  lines.push('', '## 执行结论', '', summary.reply || summary.error || '（无详细文本回复）', '');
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
  const execCmd = deps.execCmd || defaultExecCmd;
  const platform = normalizePlatform(parsed.flags.platform, 'auto');
  const format = String(parsed.flags.format || 'json').trim().toLowerCase();
  const includeAuto = Boolean(parsed.flags['include-auto']);

  // Prefer multi-host device-pool CLI so remote SSH hosts + live busy/free status are shown
  try {
    const poolArgs = ['list', '--format', format];
    if (platform && platform !== 'auto' && platform !== 'web') {
      poolArgs.push('--platform', platform);
    }
    if (includeAuto) poolArgs.push('--include-auto');
    const poolRes = await execCmd('device-pool', poolArgs, {
      env: deps.env || process.env,
      timeoutMs: 12_000,
      forwardStderr: false,
    });
    if (poolRes.code === 0 && poolRes.stdout.trim()) {
      stdoutWrite(poolRes.stdout);
      return 0;
    }
  } catch {
    // Fallback to local device discovery
  }

  const devices = await listAvailableDevices({ platform }, { execCmd });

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
          runner: parsed.flags.runner,
          runnerUrl: parsed.flags['runner-url'],
          durationMs,
          cascade: !parsed.flags['no-cascade'],
        },
        fsImpl
      );
      const stats = summarizeTree(file, fsImpl);
      const caseStats = summarizeCaseScope(file, nodeId, fsImpl);
      stdoutWrite(
        `${JSON.stringify({ ok: true, nodeId, status, ...(caseStats ? { caseStats } : {}), stats })}\n`
      );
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
          runner: parsed.flags.runner,
          runnerUrl: parsed.flags['runner-url'],
          cascade: !parsed.flags['no-cascade'],
        },
        fsImpl
      );
      const stats = summarizeTree(file, fsImpl);
      const caseStats = summarizeCaseScope(file, ids, fsImpl);
      stdoutWrite(
        `${JSON.stringify({
          ok: true,
          updatedCount: ids.length - missing.length,
          missing,
          ...(caseStats ? { caseStats } : {}),
          stats,
        })}\n`
      );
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

async function processCapturedLearnings({
  replies,
  scope,
  mode,
  maxItems,
  useAi,
  cwd,
  platform,
  source = 'autotest',
  injectedCount = 0,
  execCmd,
  env,
  homeDir,
  configPath,
  knowledgeDir,
  fsImpl,
  stderrWrite,
}) {
  const normalizedMode = normalizeKnowledgeMode(mode, 'auto');
  if (normalizedMode === 'off') {
    return { scope, mode: 'off', injectedCount: 0, capturedCount: 0, addedCount: 0, mergedCount: 0 };
  }

  const storeOpts = { env, homeDir, configPath, knowledgeDir, fs: fsImpl };
  const extracted = extractLearningsFromReplies(replies, { platform, source });

  const feedback = applyKnowledgeFeedback(
    scope,
    { usedIds: extracted.usedIds, invalidatedIds: extracted.invalidatedIds },
    storeOpts
  );

  let distillRes = null;
  if (extracted.learnings.length > 0) {
    appendInboxRecords(scope, extracted.learnings, storeOpts);
    distillRes = await distillKnowledge(scope, {
      mode: normalizedMode,
      maxItems,
      useAi,
      cwd,
      execCmd,
      ...storeOpts,
    });
    if (typeof stderrWrite === 'function') {
      const actionHint =
        normalizedMode === 'suggest'
          ? `已沉淀至待审核区（运行 \`t3-autotest-cli knowledge approve --scope ${scope} --all\` 生效）`
          : `已更新生效知识库`;
      stderrWrite(
        `[t3-autotest] 经验沉淀 (${scope}): 捕获 ${extracted.learnings.length} 条 → 新增 ${distillRes.addedCount} / 合并 ${distillRes.mergedCount}，${actionHint}\n`
      );
    }
  } else if (feedback.updated && typeof stderrWrite === 'function') {
    stderrWrite(
      `[t3-autotest] 经验反馈 (${scope}): 命中 ${feedback.usedCount} 条，失效 ${feedback.invalidatedCount} 条${
        feedback.archivedIds.length > 0 ? `（自动归档 ${feedback.archivedIds.join(', ')}）` : ''
      }\n`
    );
  }

  const listed = listKnowledge(scope, { status: 'all', ...storeOpts });
  const archivedMap = new Map();
  for (const it of feedback.archivedItems || []) {
    if (it?.id) archivedMap.set(it.id, it);
  }
  for (const it of distillRes?.archivedItems || []) {
    if (it?.id && !archivedMap.has(it.id)) archivedMap.set(it.id, it);
  }
  const combinedArchivedIds = Array.from(
    new Set([...(feedback.archivedIds || []), ...archivedMap.keys()])
  );

  return {
    scope,
    mode: normalizedMode,
    injectedCount,
    capturedCount: extracted.learnings.length,
    addedCount: distillRes?.addedCount || 0,
    mergedCount: distillRes?.mergedCount || 0,
    usedCount: feedback.usedCount,
    invalidatedCount: feedback.invalidatedCount,
    archivedIds: combinedArchivedIds,
    addedItems: distillRes?.addedItems || [],
    mergedItems: distillRes?.mergedItems || [],
    usedItems: feedback.usedItems || [],
    invalidatedItems: feedback.invalidatedItems || [],
    archivedItems: [...archivedMap.values()],
    activeTotal: listed.counts.active,
    pendingTotal: listed.counts.pending,
    usedAiDistill: Boolean(distillRes?.usedAiDistill),
    ...(distillRes?.distillThreadId ? { distillThreadId: distillRes.distillThreadId } : {}),
    ...(distillRes?.learnedMdPath ? { learnedMdPath: distillRes.learnedMdPath } : {}),
  };
}

async function handleKnowledge(parsed, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const homeDir = deps.homeDir || os.homedir();
  const configPath = deps.configPath || '';
  const playbooksDir = deps.playbooksDir || '';
  const knowledgeDir = deps.knowledgeDir || '';
  const execCmd = deps.execCmd || defaultExecCmd;
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));
  const sub = parsed.subcommand || 'list';
  const commonOpts = { env, homeDir, configPath, playbooksDir, knowledgeDir, fs: fsImpl };

  const { config } = readConfig(commonOpts);
  const scope = resolveKnowledgeScope({
    scope: parsed.flags.scope || '',
    playbookId: parsed.flags.playbook || config.defaultPlaybook || '',
    target: parsed.flags.target || '',
  });

  if (sub === 'scopes') {
    const scopes = listKnowledgeScopes(commonOpts);
    stdoutWrite(`${JSON.stringify({ dir: knowledgeDir || getKnowledgeDir(env, homeDir, configPath), scopes }, null, 2)}\n`);
    return 0;
  }

  if (sub === 'list') {
    const status = String(parsed.flags.status || 'all').trim().toLowerCase();
    const res = listKnowledge(scope, { status, ...commonOpts });
    if (parsed.flags.json || String(parsed.flags.format || '').toLowerCase() === 'json') {
      stdoutWrite(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    stdoutWrite(
      `领域知识库 "${res.scope}"（生效 ${res.counts.active} / 待审核 ${res.counts.pending} / 已归档 ${res.counts.archived} / inbox ${res.inboxCount}）\n`
    );
    if (res.items.length === 0) {
      stdoutWrite('（当前无匹配条目）\n');
      return 0;
    }
    for (const it of res.items) {
      const catLabel = CATEGORY_LABELS[it.category] || it.category;
      const platTag = it.platform && it.platform !== 'all' ? `[${it.platform}]` : '[all]';
      stdoutWrite(
        `- [${it.id}] (${it.status}) ${platTag} <${catLabel}> ${it.trigger} → ${it.workaround} (hits=${it.hits || 1}, fail=${it.failCount || 0})\n`
      );
    }
    return 0;
  }

  if (sub === 'record') {
    const trigger = pickNonEmptyString(parsed.flags.trigger, parsed.flags.symptom);
    const workaround = pickNonEmptyString(parsed.flags.workaround, parsed.flags.solution);
    if (!trigger || !workaround) {
      stderrWrite('knowledge record 需要 --trigger <触发场景> 与 --workaround <已验证解法>\n');
      return 1;
    }
    const appended = appendInboxRecords(
      scope,
      [
        {
          category: parsed.flags.category || 'general',
          platform: parsed.flags.platform || 'all',
          trigger,
          workaround,
          source: parsed.flags.source || 'manual',
          verified: true,
        },
      ],
      commonOpts
    );
    if (appended.appended === 0) {
      stderrWrite('经验内容过短或不符合入库要求，未写入\n');
      return 1;
    }
    let distillRes = null;
    if (parsed.flags.distill || parsed.flags.mode) {
      const mode = normalizeKnowledgeMode(parsed.flags.mode, config.knowledgeMode || 'auto');
      distillRes = await distillKnowledge(scope, {
        mode: mode === 'off' ? 'auto' : mode,
        maxItems: config.knowledgeMaxItems,
        useAi: !parsed.flags['no-ai'] && config.knowledgeAiDistill,
        cwd: pickNonEmptyString(parsed.flags.cwd, process.cwd()),
        execCmd,
        ...commonOpts,
      });
    }
    stdoutWrite(
      `${JSON.stringify(
        {
          ok: true,
          scope,
          appended: appended.appended,
          ...(distillRes ? { distill: distillRes } : {}),
        },
        null,
        2
      )}\n`
    );
    return 0;
  }

  if (sub === 'distill') {
    const mode = normalizeKnowledgeMode(parsed.flags.mode, config.knowledgeMode || 'auto');
    const res = await distillKnowledge(scope, {
      mode: mode === 'off' ? 'auto' : mode,
      maxItems: config.knowledgeMaxItems,
      useAi: !parsed.flags['no-ai'] && config.knowledgeAiDistill,
      cwd: pickNonEmptyString(parsed.flags.cwd, process.cwd()),
      execCmd,
      ...commonOpts,
    });
    stdoutWrite(`${JSON.stringify(res, null, 2)}\n`);
    return 0;
  }

  const ids = [
    ...parsed.positionals,
    ...String(parsed.flags.id || parsed.flags.ids || '')
      .split(/[,，\s]+/)
      .filter(Boolean),
  ];

  if (sub === 'approve') {
    const res = approveKnowledge(scope, { ids, all: Boolean(parsed.flags.all), ...commonOpts });
    stdoutWrite(`${JSON.stringify(res, null, 2)}\n`);
    return 0;
  }

  if (sub === 'reject') {
    const res = rejectKnowledge(scope, { ids, all: Boolean(parsed.flags.all), ...commonOpts });
    stdoutWrite(`${JSON.stringify(res, null, 2)}\n`);
    return 0;
  }

  if (sub === 'promote') {
    const res = promoteKnowledge(scope, {
      ids,
      all: Boolean(parsed.flags.all),
      playbookId: parsed.flags.playbook || '',
      ...commonOpts,
    });
    stdoutWrite(`${JSON.stringify(res, null, 2)}\n`);
    return res.ok ? 0 : 1;
  }

  if (sub === 'prune' || sub === 'remove' || sub === 'delete') {
    const res = pruneKnowledge(scope, {
      ids,
      archivedOnly: Boolean(parsed.flags.archived),
      all: Boolean(parsed.flags.all),
      ...commonOpts,
    });
    stdoutWrite(`${JSON.stringify(res, null, 2)}\n`);
    return 0;
  }

  stderrWrite(`未知的 knowledge 子命令: "${sub}"\n`);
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
          knowledgeDir: deps.knowledgeDir || getKnowledgeDir(env, homeDir, configPath),
          registeredPlaybooks: Object.keys(playbooks),
          knowledgeScopes: listKnowledgeScopes({ ...commonOpts, knowledgeDir: deps.knowledgeDir || '' }),
          config: loaded.config,
        },
        null,
        2
      )}\n`
    );
    return 0;
  }

  if (sub === 'read-form') {
    const formOpts = { ...commonOpts, knowledgeDir: deps.knowledgeDir || '' };
    const form = readConfigForm({
      ...formOpts,
      includeSchema: Boolean(parsed.flags.schema),
    });
    const knowledgeTable = buildKnowledgeConfigTable({
      ...formOpts,
      defaultScope: form.values.defaultPlaybook || 'default',
      defaultPlatform: form.values.defaultPlatform || 'all',
    });
    form.values.learnedKnowledge = knowledgeTable.values;
    if (Array.isArray(form.tabs)) {
      const knowledgeTab = form.tabs.find((t) => t.id === 'knowledge');
      if (knowledgeTab && knowledgeTable.totalCount > 0) {
        knowledgeTab.badge = String(knowledgeTable.totalCount);
      }
    }
    if (Array.isArray(form.params)) {
      // Insert right after knowledgeMode so users immediately see learned experiences in the knowledge tab
      const kmIdx = form.params.findIndex((p) => p.key === 'knowledgeMode');
      if (kmIdx >= 0) {
        form.params.splice(kmIdx + 1, 0, knowledgeTable.field);
      } else {
        form.params.push(knowledgeTable.field);
      }
    }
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
      if (parsed.flags['knowledge-mode'] !== undefined)
        payload.knowledgeMode = parsed.flags['knowledge-mode'];
      if (parsed.flags['knowledge-ai-distill'] !== undefined)
        payload.knowledgeAiDistill = parsed.flags['knowledge-ai-distill'];
      if (parsed.flags['knowledge-max-items'] !== undefined)
        payload.knowledgeMaxItems = parsed.flags['knowledge-max-items'];
      if (parsed.flags['default-timeout-minutes'] !== undefined)
        payload.defaultTimeoutMinutes = parsed.flags['default-timeout-minutes'];
    }
    const saved = writeConfigForm(payload, commonOpts);
    let knowledgeUpdates = null;
    if (payload && typeof payload.learnedKnowledge === 'object' && payload.learnedKnowledge !== null) {
      knowledgeUpdates = applyKnowledgeConfigTableEdits(payload.learnedKnowledge, {
        ...commonOpts,
        knowledgeDir: deps.knowledgeDir || '',
        defaultScope: saved.config.defaultPlaybook || 'default',
        maxItems: saved.config.knowledgeMaxItems,
      });
    }
    stdoutWrite(
      `${JSON.stringify(
        {
          ok: true,
          path: saved.path,
          config: saved.config,
          ...(knowledgeUpdates ? { knowledgeUpdates } : {}),
        },
        null,
        2
      )}\n`
    );
    return 0;
  }

  stderrWrite(`未知的 config 子命令: "${sub}"\n`);
  return 1;
}

async function handleFollowUp(parsed, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const homeDir = deps.homeDir || os.homedir();
  const configPath = deps.configPath || '';
  const knowledgeDir = deps.knowledgeDir || '';
  const execCmd = deps.execCmd || defaultExecCmd;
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

  const { config } = readConfig({ env, homeDir, configPath, fs: fsImpl });
  const knowledgeMode = parsed.flags['no-learn']
    ? 'off'
    : normalizeKnowledgeMode(parsed.flags['knowledge-mode'], config.knowledgeMode || 'auto');
  const knowledgeEnabled = knowledgeMode !== 'off';
  const platform = normalizePlatform(parsed.flags.platform, config.defaultPlatform || 'auto');
  const knowledgeScope = resolveKnowledgeScope({
    scope: parsed.flags.scope || '',
    playbookId: pickNonEmptyString(parsed.flags.playbook, config.defaultPlaybook),
    target: pickNonEmptyString(parsed.flags.target),
  });

  const prompt = buildFollowUpPrompt({
    message,
    treeViewFile: treeFile,
    platform,
    knowledgeEnabled,
  });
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

  let knowledgeSummary = null;
  if (knowledgeEnabled && res.ok && !res.waitingForInput && res.reply) {
    knowledgeSummary = await processCapturedLearnings({
      replies: [{ text: res.reply, platform, source: 'follow-up' }],
      scope: knowledgeScope,
      mode: knowledgeMode,
      maxItems: config.knowledgeMaxItems,
      useAi: !parsed.flags['no-ai'] && config.knowledgeAiDistill,
      cwd,
      platform,
      source: 'follow-up',
      execCmd,
      env,
      homeDir,
      configPath,
      knowledgeDir,
      fsImpl,
      stderrWrite,
    });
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
    ...(knowledgeSummary ? { knowledge: knowledgeSummary } : {}),
    reply: res.reply,
    ...(res.error ? { error: res.error } : {}),
  };

  stdoutWrite(`${JSON.stringify(output, null, 2)}\n`);
  return res.exitCode;
}

async function handleRun(parsed, deps) {
  const runStartedAtMs = Date.now();
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const homeDir = deps.homeDir || os.homedir();
  const configPath = deps.configPath || '';
  const playbooksDir = deps.playbooksDir || '';
  const knowledgeDir = deps.knowledgeDir || '';
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));
  const commonOpts = { env, homeDir, configPath, playbooksDir, knowledgeDir, fs: fsImpl };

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
  const rawDevice = pickNonEmptyString(parsed.flags.device);
  const rawDevicesList = splitDeviceSpecs(parsed.flags.devices);
  const deviceModeRaw = String(parsed.flags['device-mode'] || '').trim().toLowerCase();
  const deviceMode = ['inherit', 'auto', 'manual'].includes(deviceModeRaw)
    ? deviceModeRaw
    : rawDevicesList.length > 0
      ? 'manual'
      : 'inherit';
  const concurrencyRaw = Number(parsed.flags.concurrency);
  const hasExplicitConcurrency =
    parsed.flags.concurrency !== undefined &&
    String(parsed.flags.concurrency).trim() !== '' &&
    Number.isFinite(concurrencyRaw) &&
    concurrencyRaw >= 1;
  const concurrency = hasExplicitConcurrency ? Math.floor(concurrencyRaw) : 1;
  const allowPhysical = Boolean(parsed.flags['allow-physical']);
  const accountMode = pickNonEmptyString(parsed.flags['account-mode'], 'auto').toLowerCase();
  const retryFlaky = parsed.flags['no-retry-flaky'] ? false : true;
  const finalizeCloseDevice = !parsed.flags['no-finalize-close'];
  const upstreamLeaseId = pickNonEmptyString(parsed.flags['lease-id']);
  const upstreamLeasedDevices = parseLeasedDevicesJson(parsed.flags['leased-devices-json']);

  const firstSpecForInfer =
    rawDevice ||
    rawDevicesList[0] ||
    upstreamLeasedDevices[0]?.deviceId ||
    '';
  const bareDeviceForInfer = firstSpecForInfer.includes('/')
    ? firstSpecForInfer.slice(firstSpecForInfer.indexOf('/') + 1)
    : firstSpecForInfer;

  const h5Url = pickNonEmptyString(parsed.flags['h5-url']);
  const metroPort = pickNonEmptyString(parsed.flags['metro-port']);

  const explicitPlatform = normalizePlatform(parsed.flags.platform, '');
  let platform = explicitPlatform;
  if (!platform || platform === 'auto') {
    const inferred =
      upstreamLeasedDevices[0]?.platform || inferPlatformFromDeviceId(bareDeviceForInfer);
    if (inferred) {
      platform = inferred;
    } else if (
      !firstSpecForInfer &&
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
  const explicitTarget = pickNonEmptyString(
    parsed.flags.target,
    platform === 'web' ? h5Url : ''
  );
  let target = pickNonEmptyString(
    explicitTarget,
    platform !== 'web' ? upstreamLeasedDevices[0]?.appTarget : '',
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
  const caseTimeoutRaw = parsed.flags['case-timeout-minutes'];
  const caseTimeoutMinutes =
    caseTimeoutRaw !== undefined && String(caseTimeoutRaw).trim() !== ''
      ? Number(caseTimeoutRaw)
      : 12;
  const caseTimeoutMs =
    Number.isFinite(caseTimeoutMinutes) && caseTimeoutMinutes > 0
      ? Math.min(timeoutMs, Math.round(caseTimeoutMinutes * 60 * 1000))
      : timeoutMs;

  const selectedCases = treeSummary?.found ? treeSummary.cases : [];
  const useOrchestratedTurns =
    !pauseForChat && orchestrateCases && selectedCases.length > 1;
  const allCaseTitles = selectedCases.map((c) => c.title);

  // Resolve device slots (inherit upstream test-env lease OR acquire from device-pool)
  const execCmd = deps.execCmd || defaultExecCmd;
  let slots = [];
  let ownedLeaseId = '';
  let activeLeaseId = upstreamLeaseId;
  let inheritedMatched = false;

  const wantsPoolAcquire =
    !parsed.flags['dry-run'] &&
    platform !== 'web' &&
    (deviceMode === 'manual' ||
      deviceMode === 'auto' ||
      concurrency > 1 ||
      rawDevicesList.length > 0);

  if (platform !== 'web') {
    if (deviceMode === 'inherit' && upstreamLeasedDevices.length > 0) {
      const inherited = selectInheritedDeviceSlots(upstreamLeasedDevices, {
        explicitPlatform,
        concurrency,
        hasExplicitConcurrency,
        selectedCases,
      });
      if (inherited.noMatchingPlatform) {
        stderrWrite(
          `[t3-autotest] 上游已租借设备（${upstreamLeasedDevices.length} 台）中无匹配平台 ${explicitPlatform} 的设备，尝试按目标平台重新申请设备\n`
        );
      } else {
        slots = inherited.slots;
        inheritedMatched = true;
        const filterNote =
          inherited.filteredOutCount > 0
            ? `（已按平台/选中场景从 ${upstreamLeasedDevices.length} 台中筛选）`
            : '';
        stderrWrite(
          `[t3-autotest] 继承上游已租借设备（${slots.length} 台）${filterNote}：${slots
            .map((s) => formatSlotLabel(s))
            .join('、')}\n`
        );
      }
    }
    if (!inheritedMatched && (wantsPoolAcquire || (deviceMode === 'inherit' && upstreamLeasedDevices.length > 0 && !parsed.flags['dry-run']))) {
      const requestedDevices =
        deviceMode === 'manual'
          ? rawDevicesList.length > 0
            ? rawDevicesList
            : rawDevice
              ? [rawDevice]
              : []
          : [];
      const desiredCount =
        requestedDevices.length > 0
          ? requestedDevices.length
          : Math.max(
              1,
              selectedCases.length > 0 ? Math.min(concurrency, selectedCases.length) : concurrency
            );
      const acq = await acquireFromDevicePool(
        {
          requestedDevices,
          count: desiredCount,
          platform,
          allowPhysical,
          accountMode,
          ownerPid: process.pid,
          ownerLabel: pickNonEmptyString(
            parsed.flags.title,
            `T3 自动化测试 · ${playbookSelection.playbook?.name || path.basename(cwd)}${platform !== 'auto' ? ` (${platform})` : ''}`
          ),
          allowPartial: requestedDevices.length === 0,
        },
        { execCmd, env }
      );
      if (acq.ok && acq.devices.length > 0) {
        slots = acq.devices;
        ownedLeaseId = acq.leaseId;
        activeLeaseId = acq.leaseId;
        stderrWrite(
          `[t3-autotest] 已从设备池租借 ${slots.length} 台空闲设备${
            acq.partial ? `（请求 ${desiredCount} 台，当前空闲 ${slots.length} 台）` : ''
          }：${slots.map((s) => formatSlotLabel(s)).join('、')}\n`
        );
      } else if (acq.available) {
        // device-pool is installed and explicitly rejected (e.g. selected device busy / no free devices)
        stderrWrite(`[t3-autotest] 申请设备失败：${acq.error}\n`);
        stdoutWrite(`${JSON.stringify({ ok: false, status: 'failed', error: acq.error }, null, 2)}\n`);
        return 1;
      } else if (requestedDevices.length > 0) {
        // Fallback synthetic slots when device-pool CLI is not installed
        slots = requestedDevices.map((spec) => {
          const slashIdx = spec.indexOf('/');
          const hostId = slashIdx > 0 ? spec.slice(0, slashIdx) : 'local';
          const deviceId = slashIdx > 0 ? spec.slice(slashIdx + 1) : spec;
          return {
            key: `${hostId}/${deviceId}`,
            hostId,
            t3HostId: hostId,
            hostLabel: hostId === 'local' ? '本机' : hostId,
            hostKind: hostId === 'local' ? 'local' : 'ssh',
            deviceId,
            name: deviceId,
            platform: inferPlatformFromDeviceId(deviceId) || platform,
          };
        });
      }
    }
  }

  if ((!explicitPlatform || explicitPlatform === 'auto') && slots.length > 0) {
    const slotPlatforms = Array.from(
      new Set(slots.map((s) => String(s?.platform || '').trim().toLowerCase()).filter(Boolean))
    );
    if (slotPlatforms.length === 1) {
      platform = slotPlatforms[0];
    } else if (slotPlatforms.length > 1) {
      platform = slotPlatforms[0];
    }
  }

  const title = pickNonEmptyString(
    parsed.flags.title,
    `T3 自动化测试 · ${playbookSelection.playbook?.name || path.basename(cwd)}${platform !== 'auto' ? ` (${platform})` : ''}`
  );

  const primarySlot = slots[0] || null;
  if (!explicitTarget && platform !== 'web') {
    const resolvedPlaybookDefaultTarget =
      playbookSelection.playbook?.defaultTargets?.[platform] || playbookDefaultTarget;
    target = pickNonEmptyString(primarySlot?.appTarget, resolvedPlaybookDefaultTarget);
  }
  const effectiveHostId =
    primarySlot?.t3HostId ||
    (rawDevice.includes('/') ? rawDevice.slice(0, rawDevice.indexOf('/')) : '');
  const device =
    primarySlot?.deviceId ||
    (rawDevice.includes('/') ? rawDevice.slice(rawDevice.indexOf('/') + 1) : rawDevice);
  const effectiveDeviceLabel = primarySlot ? formatSlotLabel(primarySlot) : '';
  const deviceSummaryLabel =
    slots.length > 1
      ? slots.map((s) => formatSlotLabel(s)).join(', ')
      : primarySlot
        ? primarySlot.key
        : rawDevice;

  const knowledgeMode = parsed.flags['no-learn']
    ? 'off'
    : normalizeKnowledgeMode(parsed.flags['knowledge-mode'], config.knowledgeMode || 'auto');
  const knowledgeEnabled = knowledgeMode !== 'off';
  const knowledgeScope = resolveKnowledgeScope({
    scope: parsed.flags.scope || '',
    playbookId: playbookSelection.id,
    target,
  });
  const loadedKnowledge = knowledgeEnabled
    ? formatKnowledgeForPrompt(knowledgeScope, { platform, ...commonOpts })
    : { text: '', count: 0, totalActive: 0, scope: knowledgeScope };

  const basePromptCtx = {
    cwd,
    platform,
    hostId: effectiveHostId,
    device,
    deviceLabel: effectiveDeviceLabel,
    deviceEnvNotes: primarySlot?.deviceEnvNotes || '',
    accountEnvNotes: primarySlot?.accountEnvNotes || '',
    accountPolicy: primarySlot?.accountPolicy || (accountMode === 'isolated' ? 'strict' : 'reuse-first'),
    target,
    metroPort,
    h5Url,
    runDir,
    envNotes,
    playbook: playbookSelection.playbook,
    learnedKnowledgeText: loadedKnowledge.text,
    learnedKnowledgeScope: loadedKnowledge.scope,
    knowledgeEnabled,
    globalSystemPrompt: config.systemPrompt,
    globalPromptFiles: config.promptFiles,
    extraPrompt,
    promptFile,
    treeViewFile: activeTreeFile,
    treeSummary,
    casesText,
    casesFile,
    casesFileContent,
    parentOutputText,
  };

  const initialPrompt = buildInitialTestPrompt(
    {
      ...basePromptCtx,
      activeCase: useOrchestratedTurns ? selectedCases[0] : null,
      caseIndex: 0,
      totalCases: selectedCases.length,
      allCaseTitles,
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
      device: deviceSummaryLabel,
      deviceMode,
      concurrency,
      target,
      playbook: playbookSelection.id,
      knowledgeScope,
      knowledgeMode,
      knowledgeInjectedCount: loadedKnowledge.count,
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

  const activeChildren = new Set();
  let aborted = false;
  const runDeps = { ...deps, activeChildren, isAborted: () => aborted };
  const usedDeviceKeys = Array.from(
    new Set(
      (slots.length > 0
        ? slots.map((s) => s.key || s.deviceId)
        : platform !== 'web' && device
          ? [device]
          : []
      )
        .map((k) => String(k || '').trim())
        .filter(Boolean)
    )
  );
  const releasedExternalKeys = new Set();

  const releaseExternalForKeys = async (keys) => {
    if (!finalizeCloseDevice || pauseForChat || platform === 'web') return;
    const pending = (keys || []).filter((k) => k && !releasedExternalKeys.has(k));
    if (pending.length === 0) return;
    for (const k of pending) releasedExternalKeys.add(k);
    await releaseExternalDeviceSessions(pending, { execCmd, env, stderrWrite });
  };

  const cleanupOwnedLease = async () => {
    if (!ownedLeaseId) return;
    const toRelease = ownedLeaseId;
    ownedLeaseId = '';
    await releaseDevicePoolLease(toRelease, { execCmd, env });
  };

  let signalHandling = false;
  const cleanupResources = async ({ terminateChildren = false, releaseExternal = true } = {}) => {
    if (terminateChildren) {
      for (const child of Array.from(activeChildren)) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }
    if (releaseExternal) {
      await releaseExternalForKeys(usedDeviceKeys);
    }
    await cleanupOwnedLease();
  };

  const onSignal = (sig) => {
    if (signalHandling) return;
    signalHandling = true;
    aborted = true;
    stderrWrite(`[t3-autotest] 收到 ${sig} 停止信号，正在回收子进程与设备占用...\n`);
    void cleanupResources({ terminateChildren: true, releaseExternal: true }).finally(() => {
      process.exit(sig === 'SIGTERM' ? 143 : 130);
    });
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  let waitingForInput = false;
  try {
    writeTmindContext(
      {
        platform,
        ...(deviceSummaryLabel ? { device: deviceSummaryLabel } : {}),
        ...(activeLeaseId ? { deviceLeaseId: activeLeaseId } : {}),
        ...(playbookSelection.id ? { t3AutotestPlaybook: playbookSelection.id } : {}),
        ...(activeTreeFile ? { treeViewFile: activeTreeFile } : {}),
      },
      { env, fs: fsImpl }
    );

    const canRunParallel =
      !pauseForChat &&
      platform !== 'web' &&
      slots.length > 1 &&
      selectedCases.length > 1 &&
      orchestrateCases;

    let threadId = '';
    let threadLink = '';
    let threadTitle = title;
    let lastReply = '';
    let lastExitCode = 0;
    let lastError = '';
    let workers = [];
    let externalLinks = [];
    const collectedReplies = [];
    const execStartedAtMs = Date.now();
    const setupMs = Math.max(0, execStartedAtMs - runStartedAtMs);
    let casesWallMs = 0;
    let finalizeMs = 0;
    let caseTimings = [];

    if (canRunParallel) {
      stderrWrite(
        `[t3-autotest] 启动多设备并行自动化测试（${Math.min(slots.length, selectedCases.length)} 台设备并发执行 ${selectedCases.length} 个解耦场景）...\n`
      );
      const parallelRes = await runParallelCasePool({
        slots,
        cases: selectedCases,
        basePromptCtx,
        invokeT3: (req) => invokeAgentCliT3(req, runDeps),
        cwd,
        title,
        profile: pickNonEmptyString(parsed.flags['ai-profile']),
        model: pickNonEmptyString(parsed.flags['ai-model']),
        timeoutMs,
        caseTimeoutMs,
        activeTreeFile,
        retryFlaky,
        finalizeCloseDevice,
        knowledgeEnabled,
        isAborted: () => aborted,
        onReleaseDevice: (deviceKey) => releaseExternalForKeys([deviceKey]),
        stderrWrite,
        fsImpl,
        onWorkersUpdated: (liveWorkers) => {
          const liveLinks = buildWorkerExternalLinks(liveWorkers);
          const first = liveWorkers.find((w) => w.t3ThreadId) || liveWorkers[0];
          writeTmindContext(
            {
              ...(first?.t3ThreadId ? { t3ThreadId: first.t3ThreadId } : {}),
              ...(first?.t3ThreadLink ? { t3ThreadLink: first.t3ThreadLink } : {}),
              ...(liveLinks.length > 0 ? { externalLinks: JSON.stringify(liveLinks) } : {}),
            },
            { env, fs: fsImpl }
          );
        },
      });

      workers = parallelRes.workers;
      externalLinks = parallelRes.externalLinks;
      if (Array.isArray(parallelRes.collectedReplies)) {
        collectedReplies.push(...parallelRes.collectedReplies);
      }
      if (parallelRes.timing) {
        casesWallMs = parallelRes.timing.casesWallMs || 0;
        finalizeMs = parallelRes.timing.finalizeWallMs || 0;
        caseTimings = Array.isArray(parallelRes.timing.cases) ? parallelRes.timing.cases : [];
      }
      threadId = parallelRes.primaryThreadId;
      threadLink = parallelRes.primaryThreadLink;
      threadTitle = parallelRes.primaryThreadTitle;
      lastReply = parallelRes.reply;
      lastError = parallelRes.lastError;
      lastExitCode = parallelRes.anyHardError ? 1 : 0;
    } else {
      stderrWrite(
        `[t3-autotest] 启动 T3 Code 自动化测试会话（platform=${platform}${deviceSummaryLabel ? `, device=${deviceSummaryLabel}` : ''}${playbookSelection.id ? `, playbook=${playbookSelection.id}` : ''}${loadedKnowledge.count > 0 ? `, learned=${loadedKnowledge.count}` : ''}）...\n`
      );

      const singleRunnerLabel =
        effectiveDeviceLabel || device || (platform === 'web' ? 'Web 浏览器' : '');
      const firstActiveCase =
        selectedCases.length > 0 && (useOrchestratedTurns || selectedCases.length === 1)
          ? selectedCases[0]
          : null;

      if (activeTreeFile && !pauseForChat && firstActiveCase && singleRunnerLabel) {
        try {
          markTreeCaseStarted(
            activeTreeFile,
            firstActiveCase.id,
            { runner: singleRunnerLabel },
            fsImpl
          );
        } catch {
          // ignore
        }
      }

      const firstCaseStartMs = Date.now();
      const firstRes = await invokeAgentCliT3(
        {
          action: pauseForChat ? 'create' : 'start',
          cwd,
          prompt: initialPrompt,
          title,
          threadId: pickNonEmptyString(parsed.flags.thread),
          profile: pickNonEmptyString(parsed.flags['ai-profile']),
          model: pickNonEmptyString(parsed.flags['ai-model']),
          timeoutMs: useOrchestratedTurns ? caseTimeoutMs : timeoutMs,
          pauseForChat,
          autoOpen,
        },
        runDeps
      );

      threadId = firstRes.threadId;
      threadLink = firstRes.threadLink;
      threadTitle = firstRes.threadTitle || title;
      lastReply = firstRes.reply;
      if (firstRes.reply) {
        collectedReplies.push({ text: firstRes.reply, platform });
      }
      lastExitCode = firstRes.exitCode;
      lastError = firstRes.error;
      waitingForInput = firstRes.waitingForInput;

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
          firstActiveCase,
          fsImpl,
          { runner: singleRunnerLabel, runnerUrl: threadLink }
        );
        if (firstActiveCase) {
          try {
            finalizeCaseTreeState(
              activeTreeFile,
              firstActiveCase.id,
              { runner: singleRunnerLabel, runnerUrl: threadLink },
              fsImpl
            );
          } catch {
            // ignore
          }
        }
      }

      const firstCaseEndMs = Date.now();
      if (!pauseForChat) {
        const firstStatus =
          (firstActiveCase && activeTreeFile
            ? findTreeCaseStatus(activeTreeFile, firstActiveCase.id, fsImpl)
            : '') || (firstRes.waitingForInput ? 'waiting' : firstRes.ok ? 'passed' : 'failed');
        caseTimings.push({
          caseId: firstActiveCase?.id || 'run',
          title: firstActiveCase?.title || title,
          runner: singleRunnerLabel || platform,
          slotKey: primarySlot?.key || '',
          platform,
          attempt: 1,
          status: firstStatus,
          startedAt: new Date(firstCaseStartMs).toISOString(),
          endedAt: new Date(firstCaseEndMs).toISOString(),
          durationMs: Math.max(0, firstCaseEndMs - firstCaseStartMs),
        });
      }

      // Multi-case sequential orchestration in the same T3 Code thread
      if (useOrchestratedTurns && firstRes.ok && !waitingForInput && !aborted && threadId) {
        for (let i = 1; i < selectedCases.length; i++) {
          if (aborted) break;
          const nextCase = selectedCases[i];
          stderrWrite(
            `[t3-autotest] 推进场景 ${i + 1}/${selectedCases.length}: ${nextCase.title}...\n`
          );
          if (activeTreeFile && singleRunnerLabel) {
            try {
              markTreeCaseStarted(
                activeTreeFile,
                nextCase.id,
                { runner: singleRunnerLabel, runnerUrl: threadLink },
                fsImpl
              );
            } catch {
              // ignore
            }
          }
          const stepStartMs = Date.now();
          const contPrompt = buildCaseContinuePrompt({
            activeCase: nextCase,
            caseIndex: i,
            totalCases: selectedCases.length,
            treeViewFile: activeTreeFile,
            platform,
            device,
            hostId: effectiveHostId,
            deviceLabel: effectiveDeviceLabel,
          });
          const stepRes = await invokeAgentCliT3(
            {
              action: 'send',
              cwd,
              threadId,
              prompt: contPrompt,
              timeoutMs: caseTimeoutMs,
            },
            runDeps
          );
          if (stepRes.threadLink) threadLink = stepRes.threadLink;
          if (stepRes.reply) {
            lastReply = stepRes.reply;
            collectedReplies.push({ text: stepRes.reply, platform });
          }
          lastExitCode = stepRes.exitCode;
          lastError = stepRes.error;
          waitingForInput = stepRes.waitingForInput;
          if (activeTreeFile) {
            applyCaseResultFallback(activeTreeFile, stepRes.reply, nextCase, fsImpl, {
              runner: singleRunnerLabel,
              runnerUrl: threadLink,
            });
            try {
              finalizeCaseTreeState(
                activeTreeFile,
                nextCase.id,
                { runner: singleRunnerLabel, runnerUrl: threadLink },
                fsImpl
              );
            } catch {
              // ignore
            }
          }
          const stepEndMs = Date.now();
          const stepStatus =
            (activeTreeFile ? findTreeCaseStatus(activeTreeFile, nextCase.id, fsImpl) : '') ||
            (stepRes.waitingForInput ? 'waiting' : stepRes.ok ? 'passed' : 'failed');
          caseTimings.push({
            caseId: nextCase.id,
            title: nextCase.title,
            runner: singleRunnerLabel || platform,
            slotKey: primarySlot?.key || '',
            platform,
            attempt: 1,
            status: stepStatus,
            startedAt: new Date(stepStartMs).toISOString(),
            endedAt: new Date(stepEndMs).toISOString(),
            durationMs: Math.max(0, stepEndMs - stepStartMs),
          });
          if (!stepRes.ok || waitingForInput) {
            break;
          }
        }

        casesWallMs = Math.max(0, Date.now() - execStartedAtMs);

        if (!aborted && lastExitCode === 0 && !waitingForInput) {
          const progressStats = activeTreeFile ? summarizeTree(activeTreeFile, fsImpl) : null;
          stderrWrite(`[t3-autotest] 全部场景执行完成，发起统一收尾...\n`);
          const finStartMs = Date.now();
          const finalRes = await invokeAgentCliT3(
            {
              action: 'send',
              cwd,
              threadId,
              prompt: buildFinalizePrompt({
                treeViewFile: activeTreeFile,
                progressStats,
                platform,
                knowledgeEnabled,
              }),
              timeoutMs,
            },
            runDeps
          );
          finalizeMs = Math.max(0, Date.now() - finStartMs);
          if (finalRes.threadLink) threadLink = finalRes.threadLink;
          if (finalRes.reply) {
            lastReply = finalRes.reply;
            collectedReplies.push({ text: finalRes.reply, platform });
          }
          if (finalRes.exitCode !== 0) {
            lastExitCode = finalRes.exitCode;
            lastError = finalRes.error;
            waitingForInput = finalRes.waitingForInput;
          }
        }
      } else {
        casesWallMs = Math.max(0, Date.now() - execStartedAtMs);
      }
    }

    let knowledgeSummary = null;
    let knowledgeMs = 0;
    if (knowledgeEnabled && !waitingForInput && collectedReplies.length > 0) {
      const knowledgeStartMs = Date.now();
      knowledgeSummary = await processCapturedLearnings({
        replies: collectedReplies,
        scope: knowledgeScope,
        mode: knowledgeMode,
        maxItems: config.knowledgeMaxItems,
        useAi: !parsed.flags['no-ai'] && config.knowledgeAiDistill,
        cwd,
        platform,
        source: 'autotest',
        injectedCount: loadedKnowledge.count,
        execCmd,
        env,
        homeDir,
        configPath,
        knowledgeDir,
        fsImpl,
        stderrWrite,
      });
      knowledgeMs = Math.max(0, Date.now() - knowledgeStartMs);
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

    const runEndedAtMs = Date.now();
    const totalMs = Math.max(0, runEndedAtMs - runStartedAtMs);

    // Best-effort read-only token usage collection from T3 local statev2.sqlite
    let tokenUsageSummary = null;
    try {
      const threadIdsToQuery = [
        ...(workers.length > 0 ? workers.map((w) => w.t3ThreadId) : [threadId]),
        knowledgeSummary?.distillThreadId || '',
      ].filter(Boolean);

      if (threadIdsToQuery.length > 0) {
        const usageByThread = await readT3ThreadsTokenUsage(threadIdsToQuery, {
          sinceMs: runStartedAtMs,
          env,
          homeDir,
          t3DbPath: deps.t3DbPath || '',
          fs: fsImpl,
        });

        if (usageByThread.size > 0) {
          const stripTurnDetails = (u) => {
            if (!u) return null;
            const { turnDetails: _omit, ...rest } = u;
            return rest;
          };
          const breakdown = [];
          if (workers.length > 0) {
            for (const w of workers) {
              const wu = w.t3ThreadId ? usageByThread.get(w.t3ThreadId) : null;
              if (wu) {
                const clean = stripTurnDetails(wu);
                w.tokenUsage = clean;
                breakdown.push({
                  label: w.deviceLabel || w.slotKey || w.t3ThreadId,
                  kind: 'worker',
                  ...clean,
                });
              }
            }
          } else if (threadId && usageByThread.has(threadId)) {
            const clean = stripTurnDetails(usageByThread.get(threadId));
            breakdown.push({
              label: effectiveDeviceLabel || deviceSummaryLabel || platform || '主会话',
              kind: 'session',
              ...clean,
            });
          }

          if (knowledgeSummary?.distillThreadId && usageByThread.has(knowledgeSummary.distillThreadId)) {
            const clean = stripTurnDetails(usageByThread.get(knowledgeSummary.distillThreadId));
            knowledgeSummary.tokenUsage = clean;
            breakdown.push({
              label: '经验沉淀（AI 提炼）',
              kind: 'knowledge',
              ...clean,
            });
          }

          matchTurnUsageToCases(caseTimings, usageByThread, { defaultThreadId: threadId });

          const grandTotal = aggregateTokenUsageEntries(breakdown);
          if (grandTotal) {
            tokenUsageSummary = {
              ...grandTotal,
              source: 't3-statev2',
              breakdown,
            };
          }
        }
      }
    } catch {
      // ignore token usage collection failures — never impact test run
    }

    const timing = {
      startedAt: new Date(runStartedAtMs).toISOString(),
      endedAt: new Date(runEndedAtMs).toISOString(),
      totalMs,
      setupMs,
      casesWallMs,
      finalizeMs,
      knowledgeMs,
      ...(caseTimings.length > 0 ? { cases: caseTimings } : {}),
    };

    const parallelTag = workers.length > 1 ? ` · ${workers.length}机并行` : '';
    const summary = {
      ok: status === 'passed',
      status,
      parallel: workers.length > 1,
      durationMs: totalMs,
      timing,
      ...(tokenUsageSummary ? { tokenUsage: tokenUsageSummary } : {}),
      summary: treeStats?.found
        ? `${threadTitle}${parallelTag}（${treeStats.passed}/${treeStats.total} 通过${treeStats.failed ? ` · ${treeStats.failed} 失败` : ''}${treeStats.blocked ? ` · ${treeStats.blocked} 阻塞` : ''}）`
        : `${threadTitle}${parallelTag}`,
      cwd,
      platform,
      device: deviceSummaryLabel,
      target,
      playbook: playbookSelection.id,
      t3ThreadId: threadId,
      t3ThreadLink: threadLink,
      t3ThreadTitle: threadTitle,
      ...(workers.length > 0 ? { workers } : {}),
      ...(externalLinks.length > 0 ? { externalLinks } : {}),
      ...(activeTreeFile ? { treeViewFile: activeTreeFile } : {}),
      ...(treeStats?.found ? { treeStats } : {}),
      ...(knowledgeSummary ? { knowledge: knowledgeSummary } : {}),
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
        ...(deviceSummaryLabel ? { device: deviceSummaryLabel } : {}),
        ...(threadId ? { t3ThreadId: threadId } : {}),
        ...(threadLink ? { t3ThreadLink: threadLink } : {}),
        ...(threadTitle ? { t3ThreadTitle: threadTitle } : {}),
        ...(externalLinks.length > 0 ? { externalLinks: JSON.stringify(externalLinks) } : {}),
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
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (!signalHandling) {
      await cleanupResources({ releaseExternal: !waitingForInput });
    }
  }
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
    case 'knowledge':
      return handleKnowledge(parsed, deps);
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
