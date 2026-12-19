import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  BUILTIN_CONFIG,
  VALID_BACKENDS,
  getBackendsDir,
  isValidBackendName,
  loadConfig,
  mergeWithBuiltinConfig,
  normalizeRegisteredBackend,
  parseModelSpec,
  resolveExecutionConfig,
  saveConfig,
} from './config.mjs';
import {
  extractErrorText,
  extractReplyText,
  extractThreadMetadata,
  parseT3Json,
  pickNonEmptyString,
} from './t3.mjs';

export const VALID_MODES = new Set(['text', 'edit']);

export function formatHelp() {
  return `agent-cli — 统一 AI Agent 调用与模型档位管理 CLI（支持 T3 Code / Claude Code / Codex / 自定义命令）

用法:
  agent-cli run [options]             非交互式执行任务（供其他 CLI 插件统一调用）
  agent-cli start [options]           启动会话式开发任务（兼容 TMIND_CONTEXT_FILE 与多轮交互）
  agent-cli create [options]          创建或关联 T3 Code 会话并立即返回（不等待开发完成）
  agent-cli send --thread <id> ...    向已有 T3 会话继续发送回复
  agent-cli profiles [--caller <id>] [--json|--format options]
                                      列出已配置的模型档位
  agent-cli models [--json|--format options] [--include-empty]
                                      列出本机可用的模型选项（含 T3 收藏、目录与已配置模型）
  agent-cli resolve [--caller <id>] [--profile <name>] [--backend <name>] [--model <spec>] [--json]
                                      解析当前生效的后端、模型与参数（供插件统一读取）
  agent-cli backends <list|register|remove> [options]
                                      管理可扩展 Agent 后端注册（~/.config/agent-cli/backends/*.json）
  agent-cli config <show|path|init|set|set-caller|read-form|write-form> [options]
                                      查看或修改集中式模型档位配置
  agent-cli doctor [--cwd <dir>]      检测后端可用性、探测 T3 Provider 并展示各插件生效模型

run / start 常用选项:
  --cwd, -C <dir>                     工作目录（默认当前目录）
  --prompt <text>                     任务提示词（省略或传 - 时从 stdin 读取）
  --prompt-file <path>                从文件读取提示词
  --parent-output-file <path>         可选：拼接上游节点输出文件
  --caller <id>                       调用方插件 ID（如 git-commit / git-merge / t3-thread）
  --profile <name>                    模型档位（fast | balanced | coding | 自定义档位名）
  --mode <text|edit>                  执行模式：text（只读文本生成，run 默认）| edit（允许改代码，start 默认）
  --backend <name>                    强制后端：auto | t3 | claude | codex | custom
  --provider <id>                     显式指定 T3 Provider 实例 ID
  --model <slug|provider/slug>        显式指定模型（支持 provider/model 或 backend:model 简写）
  --option <k=v>                      模型参数（可重复，如 --option effort=low）
  --title <text>                      T3 会话标题
  --thread <id>                       复用已有 T3 会话继续对话（仅 t3 后端生效）
  --worktree <base>                   T3 Worktree 基准分支 / tag / commit
  --branch <name>                     T3 新建 Worktree 分支名
  --add-dir <dir>                     额外授权目录（claude / codex 编辑模式使用，如 git common dir）
  --output-schema <file>              JSON Schema 文件（t3 / codex 支持）
  --custom-cmd <cmd>                  --backend custom 时执行的命令
  --timeout-ms <ms>                   超时毫秒数（run 默认 300000；start / send 默认 0 即不限超时）
  --json                              以标准 JSON 输出结果到 stdout

create 额外选项:
  --thread <id>                       关联已有 T3 Thread ID（留空则新建会话）
  --open                              创建或关联后在默认浏览器中打开 T3 会话链接
  --wait-continue                     创建或关联后以退出码 2 暂停流水线，等待对话完成后手动继续

config 子命令示例:
  agent-cli config path
  agent-cli config show
  agent-cli config init [--force]
  agent-cli config set fast --backend t3 --provider antigravity_2 --model gemini-3-flash --option effort=low
  agent-cli config set coding --backend t3 --provider antigravity_2 --model gemini-4-neon --option effort=high
  agent-cli config set-caller git-commit fast
`;
}

function parseOptionPair(raw, flagName = '--option') {
  const str = String(raw || '').trim();
  const eqIdx = str.indexOf('=');
  if (eqIdx <= 0 || eqIdx === str.length - 1) {
    throw new Error(`参数 ${flagName} 格式应为 key=value，收到: "${raw}"`);
  }
  const key = str.slice(0, eqIdx).trim();
  const value = str.slice(eqIdx + 1).trim();
  if (!key || !value) {
    throw new Error(`参数 ${flagName} 格式应为 key=value，收到: "${raw}"`);
  }
  return [key, value];
}

export function parseArgs(argv) {
  const [rawSub, ...rest] = argv;
  if (!rawSub || rawSub === '-h' || rawSub === '--help' || rawSub === 'help') {
    return { subcommand: 'help', positionals: [], flags: {}, options: {} };
  }

  const subcommand = rawSub.toLowerCase();
  const positionals = [];
  const flags = {};
  const options = {};

  const boolFlags = new Set([
    'json',
    'force',
    'include-empty',
    'no-default',
    'clear-options',
    'clear-model',
    'clear-provider',
    'open',
    'wait-continue',
    'schema',
    'stdin',
    'help',
  ]);

  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === '-h' || token === '--help') {
      return { subcommand: 'help', positionals: [], flags: {}, options: {} };
    }
    if (token === '--') {
      positionals.push(...rest.slice(i + 1));
      break;
    }
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      continue;
    }

    if (token === '-C') {
      const next = rest[i + 1];
      if (next === undefined) throw new Error('参数 -C 缺少值');
      flags.cwd = next;
      i += 1;
      continue;
    }

    if (!token.startsWith('--')) {
      throw new Error(`未知参数: ${token}`);
    }

    const eqIndex = token.indexOf('=');
    let key;
    let val;
    if (eqIndex > 2) {
      key = token.slice(2, eqIndex);
      val = token.slice(eqIndex + 1);
    } else {
      key = token.slice(2);
      if (boolFlags.has(key)) {
        val = true;
      } else {
        const next = rest[i + 1];
        if (next === undefined) {
          throw new Error(`参数 --${key} 缺少值`);
        }
        val = next;
        i += 1;
      }
    }

    if (key === 'option') {
      const [optK, optV] = parseOptionPair(val, '--option');
      options[optK] = optV;
    } else {
      flags[key] = val;
    }
  }

  return { subcommand, positionals, flags, options };
}

export function composeMessage(primaryText, parentOutputFile, fsImpl = fs) {
  const base = typeof primaryText === 'string' ? primaryText : '';
  if (!parentOutputFile) {
    return base;
  }
  try {
    if (fsImpl.existsSync(parentOutputFile) && fsImpl.statSync(parentOutputFile).isFile()) {
      const upstream = fsImpl.readFileSync(parentOutputFile, 'utf-8').trim();
      if (upstream) {
        return `${base}\n\n---\n上游节点输出：\n${upstream}`;
      }
    }
  } catch {
    // Ignore unreadable parent output file
  }
  return base;
}

export function writeContextFile(contextFilePath, metadata, fsImpl = fs) {
  if (!contextFilePath || !metadata || Object.keys(metadata).length === 0) {
    return;
  }
  fsImpl.mkdirSync(path.dirname(contextFilePath), { recursive: true });
  let existing = {};
  if (typeof fsImpl.existsSync === 'function' && fsImpl.existsSync(contextFilePath)) {
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(contextFilePath, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    } catch {
      // ignore malformed existing context file
    }
  }
  const merged = { ...existing, ...metadata };
  const content = `${JSON.stringify(merged, null, 2)}\n`;
  if (typeof fsImpl.renameSync === 'function') {
    const tmpPath = `${contextFilePath}.tmp.${process.pid}.${Date.now()}`;
    try {
      fsImpl.writeFileSync(tmpPath, content, 'utf-8');
      fsImpl.renameSync(tmpPath, contextFilePath);
      return;
    } catch {
      try {
        fsImpl.rmSync?.(tmpPath, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
  fsImpl.writeFileSync(contextFilePath, content, 'utf-8');
}

function defaultReadStdin() {
  if (process.stdin.isTTY) {
    return Promise.resolve('');
  }
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', (err) => reject(err));
  });
}

export function defaultExecCmd(bin, args, options = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    stdinText,
    forwardStderr = false,
    timeoutMs = 300_000,
    stderrWrite = (s) => process.stderr.write(s),
  } = options;

  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env,
      stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer;

    const forwardSignal = (sig) => {
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
    };
    const cleanupSignals = () => {
      process.removeListener('SIGTERM', onTerm);
      process.removeListener('SIGINT', onInt);
    };
    const onTerm = () => forwardSignal('SIGTERM');
    const onInt = () => forwardSignal('SIGINT');
    process.once('SIGTERM', onTerm);
    process.once('SIGINT', onInt);

    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupSignals();
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        resolve({
          code: 124,
          stdout,
          stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms`.trim(),
        });
      }, timeoutMs);
      timer.unref?.();
    }

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf-8');
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf-8');
      stderr += text;
      if (forwardStderr) {
        stderrWrite(text);
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      cleanupSignals();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      cleanupSignals();
      resolve({ code: code ?? 1, stdout, stderr });
    });

    if (stdinText !== undefined && child.stdin) {
      child.stdin.end(stdinText, 'utf-8');
    }
  });
}

export function defaultExecShell(command, options = {}) {
  const shell = process.env.SHELL || '/bin/zsh';
  return defaultExecCmd(shell, ['-c', command], options);
}

async function isBinaryAvailable(bin, deps) {
  if (typeof deps.checkBinary === 'function') {
    return Boolean(await deps.checkBinary(bin));
  }
  const execCmd = deps.execCmd || defaultExecCmd;
  const checker = process.platform === 'win32' ? 'where' : 'which';
  try {
    const res = await execCmd(checker, [bin], { timeoutMs: 5000 });
    return res.code === 0;
  } catch {
    return false;
  }
}

async function isRegisteredBackendAvailable(backendDef, deps) {
  if (!backendDef) return false;
  if (!backendDef.checkCommand) return true;
  const execShell = deps.execShell || defaultExecShell;
  try {
    const res = await execShell(backendDef.checkCommand, {
      env: deps.env || process.env,
      timeoutMs: 5000,
    });
    return res.code === 0;
  } catch {
    return false;
  }
}

export async function resolveBackend(
  requestedBackend,
  customCmd,
  deps,
  registeredBackends = {}
) {
  const mode = String(requestedBackend || 'auto').trim().toLowerCase();
  if (mode === 'custom') {
    if (!customCmd || !customCmd.trim()) {
      throw new Error('选择 backend="custom" 时必须提供 --custom-cmd 或在档位配置中设置 command');
    }
    return 'custom';
  }
  if (mode === 't3' || mode === 'claude' || mode === 'codex') {
    const ok = await isBinaryAvailable(mode, deps);
    if (!ok) {
      throw new Error(`未检测到后端 CLI "${mode}"，请先安装或在配置中切换 backend`);
    }
    return mode;
  }
  if (registeredBackends && registeredBackends[mode]) {
    const def = registeredBackends[mode];
    const ok = await isRegisteredBackendAvailable(def, deps);
    if (!ok) {
      throw new Error(`未检测到扩展后端 "${def.label || mode}"，请先安装对应 CLI`);
    }
    if (!customCmd && !def.command) {
      throw new Error(`扩展后端 "${mode}" 未配置执行 command，无法通过 agent-cli 直接执行`);
    }
    return mode;
  }
  if (mode === 'auto') {
    for (const candidate of ['t3', 'claude', 'codex']) {
      if (await isBinaryAvailable(candidate, deps)) {
        return candidate;
      }
    }
    for (const def of Object.values(registeredBackends || {})) {
      if (def.command && (await isRegisteredBackendAvailable(def, deps))) {
        return def.id;
      }
    }
    throw new Error('未检测到可用的 Agent 后端 CLI（t3 / claude / codex），请至少安装其中之一');
  }
  throw new Error(`不支持的 backend: ${mode}`);
}

async function fetchLatestT3ReplyFallback(threadId, execCmd, env) {
  try {
    const showRes = await execCmd('t3', ['thread', 'show', threadId, '--messages', '4', '--json'], {
      env,
      forwardStderr: false,
      timeoutMs: 30_000,
    });
    if (showRes.code !== 0) {
      return { metadata: {}, reply: '' };
    }
    const parsed = parseT3Json(showRes.stdout);
    return {
      metadata: extractThreadMetadata(parsed),
      reply: extractReplyText(parsed),
    };
  } catch {
    return { metadata: {}, reply: '' };
  }
}

const DEFAULT_THREAD_DISCOVERY_DELAYS_MS = [
  400, 700, 1000, 1500, 2000, 2500, 3000, 3000, 3000, 3000,
];

function normalizeThreadTitle(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function getExpectedThreadTitle(request = {}) {
  const explicit = normalizeThreadTitle(request.title);
  if (explicit) return explicit;
  const prompt = typeof request.prompt === 'string' ? request.prompt : '';
  const firstNonEmptyLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return normalizeThreadTitle(firstNonEmptyLine || '');
}

function threadTitleMatches(candidateTitle, expectedTitle) {
  if (!candidateTitle || !expectedTitle) return false;
  if (candidateTitle === expectedTitle) return true;
  if (candidateTitle.length >= 8 && expectedTitle.startsWith(candidateTitle)) return true;
  if (expectedTitle.length >= 8 && candidateTitle.startsWith(expectedTitle)) return true;
  return false;
}

export function selectNewlyStartedT3Thread(threads, knownThreadIds, request = {}) {
  if (!Array.isArray(threads) || threads.length === 0) {
    return null;
  }
  const known = knownThreadIds instanceof Set ? knownThreadIds : new Set();
  const newItems = threads.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    const id = extractThreadMetadata(item).t3ThreadId;
    if (!id || known.has(id)) return false;
    return item.creationSource !== 'web';
  });

  if (newItems.length === 0) return null;
  if (newItems.length === 1) return newItems[0];

  let pool = newItems;
  const expectedTitle = getExpectedThreadTitle(request);
  if (expectedTitle) {
    const titleMatched = pool.filter((item) => {
      const candidateTitle = normalizeThreadTitle(extractThreadMetadata(item).t3ThreadTitle);
      return threadTitleMatches(candidateTitle, expectedTitle);
    });
    if (titleMatched.length === 1) return titleMatched[0];
    if (titleMatched.length > 1) pool = titleMatched;
  }

  if (request.provider || request.model) {
    const modelMatched = pool.filter((item) => {
      const meta = extractThreadMetadata(item);
      if (request.provider && meta.providerInstanceId && meta.providerInstanceId !== request.provider) {
        return false;
      }
      if (request.model && meta.model && meta.model !== request.model) {
        return false;
      }
      return Boolean(
        (request.provider && meta.providerInstanceId === request.provider) ||
          (request.model && meta.model === request.model)
      );
    });
    if (modelMatched.length === 1) return modelMatched[0];
    if (modelMatched.length > 1) pool = modelMatched;
  }

  const runningMatched = pool.filter((item) => item.status === 'running' || Boolean(item.activeRunId));
  if (runningMatched.length === 1) return runningMatched[0];

  return null;
}

async function listProjectT3Threads(cwd, execCmd, env) {
  try {
    const res = await execCmd('t3', ['thread', 'list', '--project', cwd, '--json'], {
      cwd,
      env,
      forwardStderr: false,
      timeoutMs: 10_000,
    });
    if (res.code !== 0) return null;
    const parsed = parseT3Json(res.stdout);
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.threads)) return parsed.threads;
    return null;
  } catch {
    return null;
  }
}

export async function discoverT3Threads(cwd, deps = {}) {
  const execCmd = deps.execCmd || defaultExecCmd;
  const env = deps.env || process.env;
  const ok = await isBinaryAvailable('t3', deps);
  if (!ok) return [];

  try {
    const args = ['thread', 'list', '--json'];
    if (cwd) {
      args.push('--project', cwd);
    }
    const res = await execCmd('t3', args, {
      cwd: cwd || process.cwd(),
      env,
      forwardStderr: false,
      timeoutMs: 10_000,
    });
    if (res.code !== 0) return [];
    const parsed = parseT3Json(res.stdout);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.threads)
        ? parsed.threads
        : [];
    const seen = new Map();
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const provider = pickNonEmptyString(item.providerInstanceId);
      const model = pickNonEmptyString(item.model);
      if (!provider && !model) continue;
      const key = `${provider}/${model}`;
      if (!seen.has(key)) {
        seen.set(key, { provider, model, count: 1 });
      } else {
        seen.get(key).count += 1;
      }
    }
    return Array.from(seen.values());
  } catch {
    return [];
  }
}

export function buildDefaultSessionPrompt(parentOutputFile, fsImpl = fs) {
  let upstream = '';
  if (parentOutputFile) {
    try {
      if (fsImpl.existsSync(parentOutputFile) && fsImpl.statSync(parentOutputFile).isFile()) {
        upstream = fsImpl.readFileSync(parentOutputFile, 'utf-8').trim();
      }
    } catch {
      // Ignore unreadable parent output file
    }
  }

  if (upstream) {
    return (
      '此会话由流水线创建并关联，等待用户在 T3 Code 中直接发起对话。' +
      '以下是上游节点的输出上下文，请先记住背景但暂不读取其他文件、不修改代码、不执行命令，' +
      '仅简短回复「会话已就绪，请开始对话。」即可。' +
      `\n\n---\n上游节点输出：\n${upstream}`
    );
  }

  return (
    '此会话由流水线创建并关联，等待用户在 T3 Code 中直接发起对话。' +
    '请勿读取文件、修改代码或执行命令，仅简短回复「会话已就绪，请开始对话。」即可。'
  );
}

export function buildT3StartArgs(params) {
  const args = ['thread', 'start'];
  if (params.wait !== false) {
    args.push('--wait');
  }
  args.push('--json');
  if (params.title) {
    args.push('--title', params.title);
  }
  if (params.worktree) {
    args.push('--worktree', params.worktree);
  }
  if (params.branch) {
    args.push('--branch', params.branch);
  }
  if (params.outputSchema) {
    args.push('--output-schema', params.outputSchema);
  }
  if (params.provider) {
    args.push('--provider', params.provider);
  }
  if (params.model) {
    args.push('--model', params.model);
  }
  if (params.provider && params.model && params.options) {
    for (const [k, v] of Object.entries(params.options)) {
      args.push('--option', `${k}=${v}`);
    }
  }
  args.push(params.cwd, '-');
  return args;
}

export function buildT3SendArgs(params) {
  const args = ['thread', 'send'];
  if (params.wait !== false) {
    args.push('--wait');
  }
  args.push('--json');
  if (params.outputSchema) {
    args.push('--output-schema', params.outputSchema);
  }
  args.push(params.threadId, '-');
  return args;
}

export function buildClaudeArgs(params) {
  const args = ['-p'];
  if (params.mode === 'edit') {
    args.push(
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      'Read,Edit,Write,Glob,Grep,Bash(git *)'
    );
    if (params.addDir) {
      args.push('--add-dir', params.addDir);
    }
  } else {
    args.push('--tools', '', '--no-session-persistence');
  }
  args.push('--output-format', 'text');
  if (params.model) {
    args.push('--model', params.model);
  }
  const effort = params.options?.effort || params.options?.reasoningEffort;
  if (effort) {
    args.push('--effort', String(effort));
  }
  if (params.options?.fallbackModel) {
    args.push('--fallback-model', String(params.options.fallbackModel));
  }
  return args;
}

export function buildCodexArgs(params, outFile) {
  const args = ['exec', '-C', params.cwd];
  if (params.mode === 'edit') {
    args.push('--sandbox', 'workspace-write', '--ephemeral');
    if (params.addDir) {
      args.push('--add-dir', params.addDir);
    }
  } else {
    args.push('--sandbox', 'read-only', '--ephemeral');
  }
  if (params.model) {
    args.push('-m', params.model);
  }
  if (params.outputSchema) {
    args.push('--output-schema', params.outputSchema);
  }
  if (params.options) {
    for (const [k, v] of Object.entries(params.options)) {
      const mappedKey = k === 'reasoningEffort' || k === 'effort' ? 'model_reasoning_effort' : k;
      args.push('-c', `${mappedKey}=${v}`);
    }
  }
  if (outFile) {
    args.push('-o', outFile);
  }
  args.push('-');
  return args;
}

function parseTimeoutMs(raw, fallbackMs) {
  if (raw === undefined || raw === null || raw === '') {
    return fallbackMs;
  }
  const parsed = Number.parseInt(String(raw), 10);
  if (Number.isFinite(parsed) && parsed >= 0) {
    return parsed;
  }
  return fallbackMs;
}

export async function executeAgent(request, deps = {}) {
  const fsImpl = deps.fs || fs;
  const execCmd = deps.execCmd || defaultExecCmd;
  const execShell = deps.execShell || defaultExecShell;
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));
  const env = deps.env || process.env;
  const timeoutMs = request.timeoutMs ?? (request.mode === 'edit' ? 0 : 300_000);

  const registeredBackends = request.registeredBackends || {};
  const backend = await resolveBackend(
    request.backend,
    request.customCmd,
    deps,
    registeredBackends
  );
  const baseEnv = { ...env };
  delete baseEnv.CLAUDECODE;

  const cwd = path.resolve(request.cwd || process.cwd());

  if (backend === 't3') {
    const existingThreadId =
      typeof request.threadId === 'string' ? request.threadId.trim() : '';
    const onThreadDiscovered =
      typeof request.onThreadDiscovered === 'function' ? request.onThreadDiscovered : null;

    let t3Args;
    let knownThreadIds = null;
    if (existingThreadId) {
      t3Args = buildT3SendArgs({
        threadId: existingThreadId,
        outputSchema: request.outputSchema,
      });
    } else {
      if (request.model && !request.provider) {
        stderrWrite(
          `[agent-cli] 提示: T3 Code 指定 --model "${request.model}" 通常需要同时指定 --provider（如 provider/model 或在档位中配置 provider）\n`
        );
      }

      await execCmd('t3', ['project', 'add', cwd], {
        cwd,
        env: baseEnv,
        forwardStderr: false,
        timeoutMs: 30_000,
      }).catch(() => {});

      if (onThreadDiscovered) {
        const beforeThreads = await listProjectT3Threads(cwd, execCmd, baseEnv);
        if (Array.isArray(beforeThreads)) {
          knownThreadIds = new Set(
            beforeThreads
              .map((item) => extractThreadMetadata(item).t3ThreadId)
              .filter(Boolean)
          );
        }
      }

      t3Args = buildT3StartArgs({
        cwd,
        title: request.title,
        worktree: request.worktree,
        branch: request.branch,
        outputSchema: request.outputSchema,
        provider: request.provider,
        model: request.model,
        options: request.options,
      });
    }

    let earlyMetadata = {};
    let discoveryCancelled = false;
    let activeSleepTimer = null;
    let resolveActiveSleep = null;

    const cancelDiscovery = () => {
      discoveryCancelled = true;
      if (activeSleepTimer) {
        clearTimeout(activeSleepTimer);
        activeSleepTimer = null;
      }
      if (resolveActiveSleep) {
        const fn = resolveActiveSleep;
        resolveActiveSleep = null;
        fn();
      }
    };

    const sleepCancellable = (ms) => {
      if (discoveryCancelled) return Promise.resolve();
      if (typeof deps.sleep === 'function') {
        return deps.sleep(ms);
      }
      return new Promise((resolve) => {
        resolveActiveSleep = resolve;
        activeSleepTimer = setTimeout(() => {
          activeSleepTimer = null;
          resolveActiveSleep = null;
          resolve();
        }, ms);
        activeSleepTimer.unref?.();
      });
    };

    const startPromise = execCmd('t3', t3Args, {
      cwd,
      env: baseEnv,
      stdinText: request.prompt,
      forwardStderr: Boolean(request.forwardStderr),
      timeoutMs,
      stderrWrite,
    });

    if (onThreadDiscovered) {
      if (existingThreadId) {
        void (async () => {
          try {
            const fallback = await fetchLatestT3ReplyFallback(existingThreadId, execCmd, baseEnv);
            if (discoveryCancelled) return;
            const meta = {
              t3ThreadId: existingThreadId,
              ...fallback.metadata,
            };
            if (meta.t3ThreadLink || meta.t3ThreadId) {
              earlyMetadata = meta;
              await onThreadDiscovered(meta);
            }
          } catch {
            // ignore background discovery errors
          }
        })();
      } else if (knownThreadIds !== null) {
        const delays = Array.isArray(deps.threadDiscoveryDelaysMs)
          ? deps.threadDiscoveryDelaysMs
          : DEFAULT_THREAD_DISCOVERY_DELAYS_MS;
        void (async () => {
          try {
            for (const delayMs of delays) {
              if (discoveryCancelled) return;
              await sleepCancellable(delayMs);
              if (discoveryCancelled) return;
              const currentThreads = await listProjectT3Threads(cwd, execCmd, baseEnv);
              if (discoveryCancelled || !Array.isArray(currentThreads)) continue;
              const matched = selectNewlyStartedT3Thread(currentThreads, knownThreadIds, request);
              if (!matched) continue;
              let discovered = extractThreadMetadata(matched);
              if (discovered.t3ThreadId && !discovered.t3ThreadLink) {
                const fallback = await fetchLatestT3ReplyFallback(
                  discovered.t3ThreadId,
                  execCmd,
                  baseEnv
                );
                if (discoveryCancelled) return;
                discovered = {
                  ...fallback.metadata,
                  ...discovered,
                  ...(discovered.t3ThreadLink
                    ? {}
                    : fallback.metadata.t3ThreadLink
                      ? { t3ThreadLink: fallback.metadata.t3ThreadLink }
                      : {}),
                };
              }
              if (discoveryCancelled) return;
              if (discovered.t3ThreadLink || discovered.t3ThreadId) {
                earlyMetadata = discovered;
                await onThreadDiscovered(discovered);
                return;
              }
            }
          } catch {
            // ignore background discovery errors
          }
        })();
      }
    }

    let res;
    try {
      res = await startPromise;
    } finally {
      cancelDiscovery();
    }

    const parsed = parseT3Json(res.stdout);
    const metadata = {
      ...earlyMetadata,
      ...(existingThreadId ? { t3ThreadId: existingThreadId } : {}),
      ...extractThreadMetadata(parsed),
    };
    let reply = extractReplyText(parsed);

    if (
      metadata.t3ThreadId &&
      (!metadata.t3ThreadLink || (!reply && (res.code === 0 || res.code === 2)))
    ) {
      const fallback = await fetchLatestT3ReplyFallback(metadata.t3ThreadId, execCmd, baseEnv);
      if (!metadata.t3ThreadLink && fallback.metadata.t3ThreadLink) {
        metadata.t3ThreadLink = fallback.metadata.t3ThreadLink;
      }
      if (!metadata.t3ThreadTitle && fallback.metadata.t3ThreadTitle) {
        metadata.t3ThreadTitle = fallback.metadata.t3ThreadTitle;
      }
      if (!metadata.t3WorktreePath && fallback.metadata.t3WorktreePath) {
        metadata.t3WorktreePath = fallback.metadata.t3WorktreePath;
      }
      if (!metadata.providerInstanceId && fallback.metadata.providerInstanceId) {
        metadata.providerInstanceId = fallback.metadata.providerInstanceId;
      }
      if (!metadata.model && fallback.metadata.model) {
        metadata.model = fallback.metadata.model;
      }
      if (!reply && (res.code === 0 || res.code === 2) && fallback.reply) {
        reply = fallback.reply;
      }
    }

    const errorText = extractErrorText(parsed, res.stderr);
    const waitingForInput = res.code === 2;
    const finalReply = reply || (parsed ? '' : (res.stdout || '').trim());

    return {
      ok: res.code === 0,
      exitCode: res.code,
      waitingForInput,
      reply: finalReply,
      error: res.code === 0 ? '' : errorText,
      threadId: metadata.t3ThreadId || '',
      threadLink: metadata.t3ThreadLink || '',
      threadTitle: metadata.t3ThreadTitle || '',
      worktreePath: metadata.t3WorktreePath || '',
      backend: 't3',
      profile: request.profile,
      provider: metadata.providerInstanceId || request.provider || '',
      model: metadata.model || request.model || '',
    };
  }

  if (backend === 'claude') {
    const args = buildClaudeArgs(request);
    const res = await execCmd('claude', args, {
      cwd,
      env: baseEnv,
      stdinText: request.prompt,
      forwardStderr: Boolean(request.forwardStderr),
      timeoutMs,
      stderrWrite,
    });
    return {
      ok: res.code === 0,
      exitCode: res.code,
      waitingForInput: false,
      reply: (res.stdout || '').trim(),
      error: res.code === 0 ? '' : (res.stderr || '').trim(),
      threadId: '',
      threadLink: '',
      worktreePath: '',
      backend: 'claude',
      profile: request.profile,
      provider: '',
      model: request.model || '',
    };
  }

  if (backend === 'codex') {
    const outFile = path.join(os.tmpdir(), `agent-cli-codex-${process.pid}-${Date.now()}.txt`);
    const args = buildCodexArgs({ ...request, cwd }, outFile);
    try {
      const res = await execCmd('codex', args, {
        cwd,
        env: baseEnv,
        stdinText: request.prompt,
        forwardStderr: Boolean(request.forwardStderr),
        timeoutMs,
        stderrWrite,
      });
      let reply = (res.stdout || '').trim();
      if (fsImpl.existsSync(outFile)) {
        const lastMsg = fsImpl.readFileSync(outFile, 'utf-8').trim();
        if (lastMsg) reply = lastMsg;
      }
      return {
        ok: res.code === 0,
        exitCode: res.code,
        waitingForInput: false,
        reply,
        error: res.code === 0 ? '' : (res.stderr || '').trim(),
        threadId: '',
        threadLink: '',
        worktreePath: '',
        backend: 'codex',
        profile: request.profile,
        provider: '',
        model: request.model || '',
      };
    } finally {
      try {
        fsImpl.rmSync(outFile, { force: true });
      } catch {
        // ignore
      }
    }
  }

  if (backend === 'custom' || Boolean(registeredBackends[backend])) {
    const registeredDef = registeredBackends[backend] || null;
    const cmdToRun = request.customCmd || registeredDef?.command || '';
    const stamp = `${process.pid}-${Date.now()}`;
    const promptFile = path.join(os.tmpdir(), `agent-cli-prompt-${stamp}.txt`);
    const outputFile = path.join(os.tmpdir(), `agent-cli-output-${stamp}.txt`);
    fsImpl.writeFileSync(promptFile, request.prompt, 'utf-8');
    try {
      const res = await execShell(cmdToRun, {
        cwd,
        env: {
          ...baseEnv,
          AGENT_CWD: cwd,
          AGENT_PROMPT: request.prompt,
          AGENT_PROMPT_FILE: promptFile,
          AGENT_OUTPUT_FILE: outputFile,
          AGENT_MODE: request.mode,
          AGENT_BACKEND: backend,
          AGENT_PROFILE: request.profile || '',
          AGENT_CALLER: request.caller || '',
          AGENT_PROVIDER: request.provider || '',
          AGENT_MODEL: request.model || '',
          AGENT_OPTIONS_JSON: JSON.stringify(request.options || {}),
        },
        stdinText: request.prompt,
        forwardStderr: Boolean(request.forwardStderr),
        timeoutMs,
        stderrWrite,
      });
      let rawReply = (res.stdout || '').trim();
      if (fsImpl.existsSync(outputFile)) {
        const fileReply = fsImpl.readFileSync(outputFile, 'utf-8').trim();
        if (fileReply) rawReply = fileReply;
      }

      let reply = rawReply;
      let errorText = res.code === 0 ? '' : (res.stderr || '').trim();
      if (registeredDef?.outputFormat === 'json') {
        const parsed = parseT3Json(rawReply);
        if (parsed !== undefined) {
          reply = extractReplyText(parsed);
          if (res.code !== 0) {
            errorText = extractErrorText(parsed, res.stderr) || reply;
          }
        }
      }

      return {
        ok: res.code === 0,
        exitCode: res.code,
        waitingForInput: false,
        reply,
        error: errorText,
        threadId: '',
        threadLink: '',
        worktreePath: '',
        backend,
        profile: request.profile,
        provider: request.provider || '',
        model: request.model || '',
      };
    } finally {
      try {
        fsImpl.rmSync(promptFile, { force: true });
        fsImpl.rmSync(outputFile, { force: true });
      } catch {
        // ignore
      }
    }
  }

  throw new Error(`未知后端: ${backend}`);
}

async function resolvePromptText(flags, deps) {
  const fsImpl = deps.fs || fs;
  const readStdin = deps.readStdin || defaultReadStdin;
  const envInput = deps.envInput ?? deps.env?.TMIND_INPUT ?? process.env.TMIND_INPUT;

  let primary = '';
  if (flags['prompt-file']) {
    primary = fsImpl.readFileSync(flags['prompt-file'], 'utf-8');
  } else if (flags.prompt !== undefined && flags.prompt !== '-') {
    primary = String(flags.prompt);
  } else if (flags.prompt === '-' || flags.prompt === undefined) {
    const fromStdin = await readStdin();
    primary = fromStdin || (envInput ? String(envInput) : '');
  }

  return composeMessage(primary, flags['parent-output-file'], fsImpl);
}

async function handleRunOrStart(subcommand, parsedArgs, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));
  const contextFile = deps.contextFile ?? env.TMIND_CONTEXT_FILE;
  const { flags, options } = parsedArgs;

  const defaultMode = subcommand === 'start' ? 'edit' : 'text';
  const mode = String(flags.mode || defaultMode).trim().toLowerCase();
  if (!VALID_MODES.has(mode)) {
    stderrWrite(`不支持的 --mode "${mode}"（可选: text, edit）\n`);
    return 1;
  }

  const prompt = await resolvePromptText(flags, deps);
  if (!prompt.trim()) {
    stderrWrite('缺少提示词（请传 --prompt、--prompt-file 或通过 stdin 传入）\n');
    return 1;
  }

  const loaded = loadConfig({ fs: fsImpl, env, homeDir: deps.homeDir, configPath: deps.configPath });
  const caller = flags.caller || (subcommand === 'start' ? 't3-thread' : '');

  let execCfg;
  try {
    execCfg = resolveExecutionConfig(
      {
        caller,
        profile: flags.profile,
        backend: flags.backend,
        provider: flags.provider,
        model: flags.model,
        options,
        customCmd: flags['custom-cmd'],
      },
      loaded.config,
      env,
      loaded.registeredBackends
    );
  } catch (err) {
    stderrWrite(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const defaultTimeoutMs = subcommand === 'start' ? 0 : 300_000;
  const timeoutMs = parseTimeoutMs(flags['timeout-ms'], defaultTimeoutMs);

  const cwd = (flags.cwd || process.cwd()).trim();
  const isJsonOutput = Boolean(flags.json);

  let earlyLinkNotified = false;
  const onThreadDiscovered =
    contextFile || !isJsonOutput
      ? (meta) => {
          const earlyContext = {};
          if (meta.t3ThreadId) earlyContext.t3ThreadId = meta.t3ThreadId;
          if (meta.t3ThreadLink) earlyContext.t3ThreadLink = meta.t3ThreadLink;
          if (meta.t3ThreadTitle) earlyContext.t3ThreadTitle = meta.t3ThreadTitle;
          if (meta.t3WorktreePath) earlyContext.t3WorktreePath = meta.t3WorktreePath;
          if (execCfg.profile) earlyContext.agentProfile = execCfg.profile;
          const resolvedModel = meta.model || execCfg.model;
          const resolvedProvider = meta.providerInstanceId || execCfg.provider;
          if (resolvedModel) earlyContext.agentModel = resolvedModel;
          if (resolvedProvider) earlyContext.agentProvider = resolvedProvider;
          writeContextFile(contextFile, earlyContext, fsImpl);
          if (!isJsonOutput && !earlyLinkNotified && meta.t3ThreadLink) {
            earlyLinkNotified = true;
            stderrWrite(`[agent-cli] T3 会话: ${meta.t3ThreadLink}\n`);
          }
        }
      : undefined;

  let result;
  try {
    result = await executeAgent(
      {
        cwd,
        prompt,
        mode,
        caller: execCfg.caller,
        profile: execCfg.profile,
        backend: execCfg.backend,
        provider: execCfg.provider,
        model: execCfg.model,
        options: execCfg.options,
        customCmd: execCfg.customCmd,
        registeredBackends: loaded.registeredBackends,
        title: flags.title ? String(flags.title).trim() : '',
        threadId: flags.thread ? String(flags.thread).trim() : '',
        worktree: flags.worktree ? String(flags.worktree).trim() : '',
        branch: flags.branch ? String(flags.branch).trim() : '',
        addDir: flags['add-dir'] ? String(flags['add-dir']).trim() : '',
        outputSchema: flags['output-schema'] ? String(flags['output-schema']).trim() : '',
        timeoutMs,
        forwardStderr: !isJsonOutput,
        onThreadDiscovered,
      },
      deps
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isJsonOutput) {
      stdoutWrite(
        `${JSON.stringify({
          ok: false,
          exitCode: 1,
          error: msg,
          profile: execCfg.profile,
          backend: execCfg.backend,
          provider: execCfg.provider,
          model: execCfg.model,
        })}\n`
      );
    } else {
      stderrWrite(`${msg}\n`);
    }
    return 1;
  }

  const contextMeta = {};
  if (result.threadId) contextMeta.t3ThreadId = result.threadId;
  if (result.threadLink) contextMeta.t3ThreadLink = result.threadLink;
  if (result.threadTitle) contextMeta.t3ThreadTitle = result.threadTitle;
  if (result.worktreePath) contextMeta.t3WorktreePath = result.worktreePath;
  if (result.profile) contextMeta.agentProfile = result.profile;
  if (result.model) contextMeta.agentModel = result.model;
  if (result.provider) contextMeta.agentProvider = result.provider;
  writeContextFile(contextFile, contextMeta, fsImpl);

  if (isJsonOutput) {
    stdoutWrite(`${JSON.stringify(result)}\n`);
    return result.exitCode;
  }

  if (result.reply) {
    stdoutWrite(result.reply.endsWith('\n') ? result.reply : `${result.reply}\n`);
  } else if (result.waitingForInput) {
    stdoutWrite('Agent 正在等待你的进一步回复。\n');
  } else if (!result.ok && result.error) {
    stderrWrite(`${result.error}\n`);
  }

  return result.exitCode;
}

async function openExternalUrl(url, deps = {}) {
  if (!url) return false;
  if (typeof deps.openUrl === 'function') {
    const res = await deps.openUrl(url);
    return res !== false;
  }
  const execCmd = deps.execCmd || defaultExecCmd;
  const env = deps.env || process.env;
  const platform = deps.platform || process.platform;
  try {
    if (platform === 'darwin') {
      const res = await execCmd('open', [url], { env, forwardStderr: false, timeoutMs: 5000 });
      return res.code === 0;
    }
    if (platform === 'win32') {
      const res = await execCmd('cmd', ['/c', 'start', '', url], {
        env,
        forwardStderr: false,
        timeoutMs: 5000,
      });
      return res.code === 0;
    }
    const res = await execCmd('xdg-open', [url], { env, forwardStderr: false, timeoutMs: 5000 });
    return res.code === 0;
  } catch {
    return false;
  }
}

async function handleCreate(parsedArgs, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const execCmd = deps.execCmd || defaultExecCmd;
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));
  const contextFile = deps.contextFile ?? env.TMIND_CONTEXT_FILE;
  const { flags, options } = parsedArgs;
  const isJsonOutput = Boolean(flags.json);
  const waitContinue = Boolean(flags['wait-continue']);
  const shouldOpen = Boolean(flags.open);

  const emitFailure = (message, code = 1) => {
    if (isJsonOutput) {
      stdoutWrite(
        `${JSON.stringify({
          ok: false,
          exitCode: code,
          error: message,
          backend: 't3',
        })}\n`
      );
    } else {
      stderrWrite(`${message}\n`);
    }
    return code;
  };

  const t3Available = await isBinaryAvailable('t3', deps);
  if (!t3Available) {
    return emitFailure('未检测到 t3 CLI，请先安装 T3 Code CLI 后重试');
  }

  const loaded = loadConfig({ fs: fsImpl, env, homeDir: deps.homeDir, configPath: deps.configPath });
  const rawModelFlag = typeof flags.model === 'string' ? flags.model.trim() : '';
  if (rawModelFlag) {
    const parsedModelFlag = parseModelSpec(rawModelFlag, '', '', loaded.registeredBackends);
    if (parsedModelFlag.backend && parsedModelFlag.backend !== 't3') {
      return emitFailure(
        `创建 T3 会话仅支持 T3 模型，不支持 "${parsedModelFlag.backend}" 模型: ${rawModelFlag}`
      );
    }
  }

  const caller = flags.caller || 't3-session';

  let execCfg;
  try {
    execCfg = resolveExecutionConfig(
      {
        caller,
        profile: flags.profile,
        backend: 't3',
        provider: flags.provider,
        model: flags.model,
        options,
      },
      loaded.config,
      env,
      loaded.registeredBackends
    );
  } catch (err) {
    return emitFailure(err instanceof Error ? err.message : String(err));
  }

  const cwd = path.resolve((flags.cwd || process.cwd()).trim());
  const timeoutMs = flags['timeout-ms']
    ? Number.parseInt(String(flags['timeout-ms']), 10)
    : 60_000;
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 60_000;
  const baseEnv = { ...env };
  delete baseEnv.CLAUDECODE;

  const existingThreadId = typeof flags.thread === 'string' ? flags.thread.trim() : '';
  const explicitTitle = typeof flags.title === 'string' ? flags.title.trim() : '';
  let action = 'created';
  let metadata = {};

  if (existingThreadId) {
    action = 'attached';
    let showRes;
    try {
      showRes = await execCmd('t3', ['thread', 'show', existingThreadId, '--messages', '1', '--json'], {
        cwd,
        env: baseEnv,
        forwardStderr: false,
        timeoutMs: effectiveTimeoutMs,
      });
    } catch (err) {
      return emitFailure(err instanceof Error ? err.message : String(err));
    }

    const parsed = parseT3Json(showRes.stdout);
    if (showRes.code !== 0) {
      const errText =
        extractErrorText(parsed, showRes.stderr) ||
        `获取 T3 会话失败（threadId=${existingThreadId}，exitCode=${showRes.code}）`;
      return emitFailure(errText, showRes.code || 1);
    }

    metadata = {
      t3ThreadId: existingThreadId,
      ...extractThreadMetadata(parsed),
    };
    if (explicitTitle && !metadata.t3ThreadTitle) {
      metadata.t3ThreadTitle = explicitTitle;
    }
  } else {
    if (execCfg.model && !execCfg.provider && !isJsonOutput) {
      stderrWrite(
        `[agent-cli] 提示: T3 Code 指定 --model "${execCfg.model}" 通常需要同时指定 --provider（如 provider/model 或在档位中配置 provider）\n`
      );
    }

    await execCmd('t3', ['project', 'add', cwd], {
      cwd,
      env: baseEnv,
      forwardStderr: false,
      timeoutMs: 30_000,
    }).catch(() => {});

    let explicitPrompt = '';
    if (flags['prompt-file']) {
      try {
        explicitPrompt = fsImpl.readFileSync(flags['prompt-file'], 'utf-8');
      } catch (err) {
        return emitFailure(
          `读取提示词文件失败 (${flags['prompt-file']}): ${err instanceof Error ? err.message : String(err)}`
        );
      }
    } else if (typeof flags.prompt === 'string') {
      explicitPrompt = flags.prompt;
    }

    const message = explicitPrompt.trim()
      ? composeMessage(explicitPrompt, flags['parent-output-file'], fsImpl)
      : buildDefaultSessionPrompt(flags['parent-output-file'], fsImpl);

    const threadTitle = explicitTitle || path.basename(cwd);
    const startArgs = buildT3StartArgs({
      cwd,
      wait: false,
      title: threadTitle,
      worktree: flags.worktree ? String(flags.worktree).trim() : '',
      branch: flags.branch ? String(flags.branch).trim() : '',
      provider: execCfg.provider,
      model: execCfg.model,
      options: execCfg.options,
    });

    let startRes;
    try {
      startRes = await execCmd('t3', startArgs, {
        cwd,
        env: baseEnv,
        stdinText: message,
        forwardStderr: !isJsonOutput,
        timeoutMs: effectiveTimeoutMs,
        stderrWrite,
      });
    } catch (err) {
      return emitFailure(err instanceof Error ? err.message : String(err));
    }

    const parsed = parseT3Json(startRes.stdout);
    if (startRes.code !== 0) {
      const errText =
        extractErrorText(parsed, startRes.stderr) ||
        `创建 T3 会话失败（exitCode=${startRes.code}）`;
      return emitFailure(errText, startRes.code || 1);
    }

    metadata = extractThreadMetadata(parsed);
    if (!metadata.t3ThreadId) {
      const firstLine = (startRes.stdout || '').trim().split(/\r?\n/)[0]?.trim();
      if (firstLine && !firstLine.includes(' ') && !firstLine.startsWith('{')) {
        metadata.t3ThreadId = firstLine;
      }
    }

    if (metadata.t3ThreadId && (!metadata.t3ThreadLink || !metadata.t3ThreadTitle)) {
      const fallback = await fetchLatestT3ReplyFallback(metadata.t3ThreadId, execCmd, baseEnv);
      if (!metadata.t3ThreadLink && fallback.metadata.t3ThreadLink) {
        metadata.t3ThreadLink = fallback.metadata.t3ThreadLink;
      }
      if (!metadata.t3ThreadTitle && fallback.metadata.t3ThreadTitle) {
        metadata.t3ThreadTitle = fallback.metadata.t3ThreadTitle;
      }
      if (!metadata.t3WorktreePath && fallback.metadata.t3WorktreePath) {
        metadata.t3WorktreePath = fallback.metadata.t3WorktreePath;
      }
      if (!metadata.providerInstanceId && fallback.metadata.providerInstanceId) {
        metadata.providerInstanceId = fallback.metadata.providerInstanceId;
      }
      if (!metadata.model && fallback.metadata.model) {
        metadata.model = fallback.metadata.model;
      }
    }

    if (!metadata.t3ThreadTitle && threadTitle) {
      metadata.t3ThreadTitle = threadTitle;
    }

    if (!metadata.t3ThreadId) {
      return emitFailure('T3 会话创建后未返回有效的 threadId');
    }
  }

  const resolvedProvider = metadata.providerInstanceId || execCfg.provider || '';
  const resolvedModel = metadata.model || execCfg.model || '';
  const resolvedTitle = metadata.t3ThreadTitle || explicitTitle || path.basename(cwd);

  const contextMeta = {};
  if (metadata.t3ThreadId) contextMeta.t3ThreadId = metadata.t3ThreadId;
  if (metadata.t3ThreadLink) contextMeta.t3ThreadLink = metadata.t3ThreadLink;
  if (resolvedTitle) contextMeta.t3ThreadTitle = resolvedTitle;
  if (metadata.t3WorktreePath) contextMeta.t3WorktreePath = metadata.t3WorktreePath;
  if (execCfg.profile) contextMeta.agentProfile = execCfg.profile;
  if (resolvedModel) contextMeta.agentModel = resolvedModel;
  if (resolvedProvider) contextMeta.agentProvider = resolvedProvider;
  writeContextFile(contextFile, contextMeta, fsImpl);

  let opened = false;
  if (shouldOpen && metadata.t3ThreadLink) {
    opened = await openExternalUrl(metadata.t3ThreadLink, deps);
    if (!opened && !isJsonOutput) {
      stderrWrite(`[agent-cli] 提示: 未能自动打开浏览器，请手动访问: ${metadata.t3ThreadLink}\n`);
    }
  }

  const exitCode = waitContinue ? 2 : 0;
  const payload = {
    ok: true,
    action,
    waitingForInput: waitContinue,
    exitCode,
    cwd,
    title: resolvedTitle,
    threadId: metadata.t3ThreadId || '',
    threadLink: metadata.t3ThreadLink || '',
    worktreePath: metadata.t3WorktreePath || '',
    opened,
    backend: 't3',
    profile: execCfg.profile,
    provider: resolvedProvider,
    model: resolvedModel,
  };

  if (isJsonOutput) {
    stdoutWrite(`${JSON.stringify(payload)}\n`);
    return exitCode;
  }

  const lines = [
    action === 'attached' ? '已关联已有 T3 会话' : '已创建并关联 T3 会话',
    `标题: ${resolvedTitle}`,
    `目录: ${cwd}`,
  ];
  if (metadata.t3WorktreePath) {
    lines.push(`Worktree: ${metadata.t3WorktreePath}`);
  }
  lines.push(`Thread ID: ${metadata.t3ThreadId}`);
  if (metadata.t3ThreadLink) {
    lines.push(`链接: ${metadata.t3ThreadLink}`);
  }
  if (resolvedModel) {
    lines.push(`模型: ${resolvedProvider ? `${resolvedProvider}/` : ''}${resolvedModel}`);
  }
  lines.push('');
  lines.push(
    waitContinue
      ? '点击「外部打开」或上方链接进入 T3 Code 进行对话，完成后点击「继续下游」或「标记完成」。'
      : '点击「外部打开」或上方链接即可进入 T3 Code 进行对话。'
  );
  stdoutWrite(`${lines.join('\n')}\n`);
  return exitCode;
}

async function handleSend(parsedArgs, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const execCmd = deps.execCmd || defaultExecCmd;
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));
  const contextFile = deps.contextFile ?? env.TMIND_CONTEXT_FILE;
  const envInput = deps.envInput ?? env.TMIND_INPUT;
  const { flags } = parsedArgs;

  const threadId = String(flags.thread || '').trim();
  if (!threadId) {
    stderrWrite('缺少 --thread 参数\n');
    return 1;
  }
  let rawMsg = flags.message ?? flags.prompt ?? envInput ?? '';
  if (!String(rawMsg).trim() && flags['prompt-file']) {
    try {
      rawMsg = fsImpl.readFileSync(flags['prompt-file'], 'utf-8');
    } catch (err) {
      stderrWrite(
        `读取提示词文件失败 (${flags['prompt-file']}): ${err instanceof Error ? err.message : String(err)}\n`
      );
      return 1;
    }
  }
  if (!String(rawMsg).trim()) {
    stderrWrite('缺少 --message 参数\n');
    return 1;
  }
  const message = composeMessage(String(rawMsg), flags['parent-output-file'], fsImpl);
  const baseEnv = { ...env };
  delete baseEnv.CLAUDECODE;

  const timeoutMs = parseTimeoutMs(flags['timeout-ms'], 0);
  const sendArgs = buildT3SendArgs({
    threadId,
    outputSchema: flags['output-schema'] ? String(flags['output-schema']).trim() : '',
  });
  const res = await execCmd('t3', sendArgs, {
    env: baseEnv,
    stdinText: message,
    forwardStderr: !flags.json,
    timeoutMs,
    stderrWrite,
  });

  const parsed = parseT3Json(res.stdout);
  const metadata = {
    t3ThreadId: threadId,
    ...extractThreadMetadata(parsed),
  };
  let reply = extractReplyText(parsed);

  if ((!reply || !metadata.t3ThreadLink) && metadata.t3ThreadId) {
    const fallback = await fetchLatestT3ReplyFallback(metadata.t3ThreadId, execCmd, baseEnv);
    Object.assign(metadata, fallback.metadata);
    if (!reply && fallback.reply) {
      reply = fallback.reply;
    }
  }

  writeContextFile(contextFile, metadata, fsImpl);

  if (flags.json) {
    stdoutWrite(
      `${JSON.stringify({
        ok: res.code === 0,
        exitCode: res.code,
        waitingForInput: res.code === 2,
        reply: reply || (parsed ? '' : (res.stdout || '').trim()),
        threadId: metadata.t3ThreadId || threadId,
        threadLink: metadata.t3ThreadLink || '',
        worktreePath: metadata.t3WorktreePath || '',
      })}\n`
    );
    return res.code;
  }

  if (reply) {
    stdoutWrite(reply.endsWith('\n') ? reply : `${reply}\n`);
  } else if (res.code === 2) {
    stdoutWrite('Agent 正在等待你的进一步回复。\n');
  } else if (!parsed && res.stdout) {
    stdoutWrite(res.stdout.endsWith('\n') ? res.stdout : `${res.stdout}\n`);
  }

  return res.code;
}

function getT3UserdataDir(env = process.env, homeDir = os.homedir()) {
  const custom = typeof env?.T3CODE_HOME === 'string' ? env.T3CODE_HOME.trim() : '';
  const base = custom ? path.resolve(custom) : path.join(homeDir, '.t3');
  return path.join(base, 'userdata');
}

function readJsonSilent(filePath, fsImpl = fs) {
  try {
    if (!fsImpl.existsSync(filePath)) return null;
    return JSON.parse(fsImpl.readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

function formatProfileModelValue(profile, registeredBackends = {}) {
  if (!profile) return '';
  const backend = String(profile.backend || 'auto').toLowerCase();
  const provider = String(profile.provider || '').trim();
  const model = String(profile.model || '').trim();
  if (!model) return '';
  if (
    backend === 'claude' ||
    backend === 'codex' ||
    (registeredBackends && registeredBackends[backend])
  ) {
    return `${backend}:${model}`;
  }
  return provider ? `${provider}/${model}` : model;
}

function formatRowModelValue(entry, rowBackend) {
  if (!entry) return '';
  const provider = String(entry.provider || '').trim();
  const model = String(entry.model || '').trim();
  if (!model) return '';
  const effectiveBackend = String(rowBackend || entry.backend || '').toLowerCase();
  if (effectiveBackend === 't3' || effectiveBackend === 'auto' || !effectiveBackend) {
    if (entry.backend && entry.backend !== 't3' && entry.backend !== 'auto') {
      return `${entry.backend}:${model}`;
    }
    return provider ? `${provider}/${model}` : model;
  }
  return `${effectiveBackend}:${model}`;
}

function extractProfileLevel(profile) {
  const opts = profile?.options;
  if (!opts || typeof opts !== 'object') return '';
  return String(
    opts.thought_level || opts.thinking || opts.effort || opts.reasoningEffort || ''
  ).trim();
}

function readT3ProviderDrivers(deps = {}) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const homeDir = deps.homeDir || os.homedir();
  const userdataDir = deps.t3UserdataDir || getT3UserdataDir(env, homeDir);
  const settings = readJsonSilent(path.join(userdataDir, 'settings.json'), fsImpl);
  const instances =
    settings?.providerInstances && typeof settings.providerInstances === 'object'
      ? settings.providerInstances
      : {};
  const drivers = {};
  for (const [id, inst] of Object.entries(instances)) {
    const driver = typeof inst?.driver === 'string' ? inst.driver.trim().toLowerCase() : '';
    if (driver) drivers[id.toLowerCase()] = driver;
  }
  return drivers;
}

function inferOptionKeyForProfile(
  backend,
  provider,
  registeredBackends = {},
  providerDrivers = {}
) {
  const b = String(backend || '').toLowerCase();
  const p = String(provider || '').toLowerCase();
  if (registeredBackends && registeredBackends[b]?.optionKey) {
    return registeredBackends[b].optionKey;
  }
  const driver = p ? String(providerDrivers?.[p] || '').toLowerCase() : '';
  const effective = driver || p;
  if (b === 'claude' || effective.startsWith('claude')) return 'effort';
  if (b === 'codex' || effective.startsWith('codex')) return 'reasoningEffort';
  if (effective.startsWith('antigravity')) return 'thought_level';
  if (effective === 'pi' || effective.startsWith('pi_') || effective.startsWith('pi-')) {
    return 'thinking';
  }
  if (effective === 'fx' || effective.startsWith('fx_') || effective.startsWith('fx-')) {
    return 'effort';
  }
  return '';
}

function resolveOptionKeyWithAutoFallback(
  backend,
  provider,
  registeredBackends = {},
  providerDrivers = {}
) {
  const optKey = inferOptionKeyForProfile(backend, provider, registeredBackends, providerDrivers);
  if (optKey) return optKey;
  const b = String(backend || '').toLowerCase();
  return !b || b === 'auto' ? 'effort' : '';
}

function applyFormProfileUpdate(
  existing,
  rawModelSpec,
  rawLevel,
  rawBackend = undefined,
  registeredBackends = {},
  providerDrivers = {}
) {
  const modelSpec = String(rawModelSpec ?? '').trim();
  const level = String(rawLevel ?? '').trim().toLowerCase();
  const explicitBackend =
    rawBackend !== undefined ? String(rawBackend ?? '').trim().toLowerCase() : '';

  if (!modelSpec) {
    const nextBackend =
      explicitBackend && isValidBackendName(explicitBackend, registeredBackends)
        ? explicitBackend
        : 'auto';
    const nextOptions = {};
    if (level && level !== 'default') {
      const optKey = resolveOptionKeyWithAutoFallback(
        nextBackend,
        '',
        registeredBackends,
        providerDrivers
      );
      if (optKey) {
        nextOptions[optKey] = level;
      }
    }
    return {
      ...existing,
      backend: nextBackend,
      provider: '',
      model: '',
      options: nextOptions,
    };
  }

  const parsed = parseModelSpec(modelSpec, '', '', registeredBackends);
  const nextBackend =
    (explicitBackend && explicitBackend !== 'auto' ? explicitBackend : '') ||
    parsed.backend ||
    (parsed.provider ? 't3' : existing.backend || 't3');
  const nextProvider = nextBackend === 't3' ? parsed.provider || existing.provider || '' : '';
  const nextModel = parsed.model || '';

  const nextOptions = {};
  if (level && level !== 'default') {
    const optKey = inferOptionKeyForProfile(
      nextBackend,
      nextProvider,
      registeredBackends,
      providerDrivers
    );
    if (optKey) {
      nextOptions[optKey] = level;
    }
  }

  return {
    ...existing,
    backend: nextBackend,
    provider: nextProvider,
    model: nextModel,
    options: nextOptions,
  };
}

function applyCallerOverrideUpdate(
  existingOverride,
  targetProfile,
  rawModelSpec,
  rawLevel,
  rawBackend = undefined,
  registeredBackends = {},
  providerDrivers = {}
) {
  const modelSpec = String(rawModelSpec ?? '').trim();
  const level = String(rawLevel ?? '').trim().toLowerCase();
  const hasLevel = Boolean(level && level !== 'default');
  const backendRaw =
    rawBackend !== undefined ? String(rawBackend ?? '').trim().toLowerCase() : '';
  const explicitBackend =
    backendRaw && isValidBackendName(backendRaw, registeredBackends) ? backendRaw : '';

  if (!modelSpec && !hasLevel && !explicitBackend) {
    return null;
  }

  if (!modelSpec) {
    const effectiveBackend = explicitBackend || targetProfile?.backend || '';
    const effectiveProvider =
      explicitBackend && explicitBackend !== targetProfile?.backend
        ? ''
        : targetProfile?.provider || '';
    const nextOptions = {};
    if (hasLevel) {
      const optKey = resolveOptionKeyWithAutoFallback(
        effectiveBackend,
        effectiveProvider,
        registeredBackends,
        providerDrivers
      );
      if (optKey) {
        nextOptions[optKey] = level;
      }
    }
    return {
      ...(explicitBackend ? { backend: explicitBackend } : {}),
      ...(Object.keys(nextOptions).length > 0 ? { options: nextOptions } : {}),
    };
  }

  const parsed = parseModelSpec(modelSpec, '', '', registeredBackends);
  const nextBackend =
    (explicitBackend && explicitBackend !== 'auto' ? explicitBackend : '') ||
    parsed.backend ||
    explicitBackend ||
    (parsed.provider ? 't3' : existingOverride?.backend || targetProfile?.backend || 't3');
  const nextProvider = nextBackend === 't3' ? parsed.provider || existingOverride?.provider || '' : '';
  const nextModel = parsed.model || '';
  const nextOptions = {};
  if (hasLevel) {
    const optKey = inferOptionKeyForProfile(
      nextBackend,
      nextProvider,
      registeredBackends,
      providerDrivers
    );
    if (optKey) {
      nextOptions[optKey] = level;
    }
  }

  return {
    ...(nextBackend ? { backend: nextBackend } : {}),
    ...(nextProvider ? { provider: nextProvider } : {}),
    model: nextModel,
    ...(Object.keys(nextOptions).length > 0 ? { options: nextOptions } : {}),
  };
}

export async function discoverLocalModels(config, deps = {}, registeredBackends = {}) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const homeDir = deps.homeDir || os.homedir();
  const userdataDir = deps.t3UserdataDir || getT3UserdataDir(env, homeDir);

  const items = [];
  const seen = new Set();

  const addItem = ({ value, label, source, backend = 't3', favorite = false }) => {
    const v = String(value || '').trim();
    if (!v || seen.has(v)) return;
    seen.add(v);
    items.push({ value: v, label: String(label || v).trim(), source, backend, favorite });
  };

  const settings = readJsonSilent(path.join(userdataDir, 'settings.json'), fsImpl);
  const manifestRaw = readJsonSilent(path.join(userdataDir, 'model-manifest.json'), fsImpl);
  const providerInstances =
    settings?.providerInstances && typeof settings.providerInstances === 'object'
      ? settings.providerInstances
      : {};
  const prefs =
    settings?.providerModelPreferences && typeof settings.providerModelPreferences === 'object'
      ? settings.providerModelPreferences
      : {};

  const isProviderEnabled = (providerId) => {
    if (!providerId) return false;
    const inst = providerInstances[providerId];
    if (!inst || typeof inst !== 'object') return true;
    return inst.enabled !== false;
  };

  const getProviderDisplayName = (providerId) => {
    const inst = providerInstances[providerId];
    if (inst && typeof inst.displayName === 'string' && inst.displayName.trim()) {
      return inst.displayName.trim();
    }
    return providerId;
  };

  // 1. T3 favorites (enabled providers first)
  if (Array.isArray(settings?.favorites)) {
    for (const fav of settings.favorites) {
      const provider = pickNonEmptyString(fav?.provider);
      const model = pickNonEmptyString(fav?.model);
      if (!provider || !model || !isProviderEnabled(provider)) continue;
      const disp = getProviderDisplayName(provider);
      addItem({
        value: `${provider}/${model}`,
        label: `★ ${disp} · ${model}`,
        source: 't3-favorite',
        backend: 't3',
        favorite: true,
      });
    }
  }

  // 2. Models already configured in agent-cli config (profiles & per-caller overrides)
  const configuredEntries = [
    ...(config?.profiles && typeof config.profiles === 'object'
      ? Object.values(config.profiles)
      : []),
    ...(config?.callerOverrides && typeof config.callerOverrides === 'object'
      ? Object.values(config.callerOverrides)
      : []),
  ];
  for (const entry of configuredEntries) {
    const val = formatProfileModelValue(entry, registeredBackends);
    if (!val) continue;
    const entryBackend =
      entry.backend && entry.backend !== 'auto'
        ? entry.backend
        : entry.provider
          ? 't3'
          : 't3';
    const disp =
      entryBackend === 'claude'
        ? 'Claude CLI'
        : entryBackend === 'codex'
          ? 'Codex CLI'
          : registeredBackends?.[entryBackend]?.label ||
            getProviderDisplayName(entry.provider || '');
    addItem({
      value: val,
      label: disp ? `${disp} · ${entry.model}` : val,
      source: 'configured',
      backend: entryBackend,
    });
  }

  // 3. Enabled T3 provider catalog models from model-manifest.json
  const manifestProviders =
    manifestRaw?.manifest?.providers && typeof manifestRaw.manifest.providers === 'object'
      ? manifestRaw.manifest.providers
      : {};

  for (const [instanceId, inst] of Object.entries(providerInstances)) {
    if (!inst || inst.enabled === false) continue;
    const hidden = new Set(
      Array.isArray(prefs[instanceId]?.hiddenModels) ? prefs[instanceId].hiddenModels : []
    );
    const baseDriver = instanceId.replace(/_\d+$/, '');
    const catalogEntry = manifestProviders[instanceId] || manifestProviders[baseDriver];
    const catalogModels = Array.isArray(catalogEntry?.models) ? catalogEntry.models : [];
    const disp = getProviderDisplayName(instanceId);

    for (const entry of catalogModels) {
      const slug =
        typeof entry === 'string'
          ? entry.trim()
          : pickNonEmptyString(entry?.slug, entry?.id);
      if (!slug || hidden.has(slug)) continue;
      const niceName =
        typeof entry === 'object' && entry?.name ? `${entry.name} (${slug})` : slug;
      addItem({
        value: `${instanceId}/${slug}`,
        label: `${disp} · ${niceName}`,
        source: 't3-catalog',
        backend: 't3',
      });
    }
  }

  // 4. Direct CLI backend shortcuts if available
  if (await isBinaryAvailable('claude', deps)) {
    for (const alias of ['haiku', 'sonnet', 'opus']) {
      addItem({
        value: `claude:${alias}`,
        label: `Claude CLI · ${alias}`,
        source: 'claude-cli',
        backend: 'claude',
      });
    }
  }
  if (await isBinaryAvailable('codex', deps)) {
    for (const alias of ['gpt-5-mini', 'gpt-5']) {
      addItem({
        value: `codex:${alias}`,
        label: `Codex CLI · ${alias}`,
        source: 'codex-cli',
        backend: 'codex',
      });
    }
  }

  // 5. Models declared by registered external backends
  for (const [id, def] of Object.entries(registeredBackends || {})) {
    for (const entry of def.models || []) {
      const rawVal = entry.value.includes(':') ? entry.value : `${id}:${entry.value}`;
      addItem({
        value: rawVal,
        label: `${def.label || id} · ${entry.label}`,
        source: `backend:${id}`,
        backend: id,
      });
    }
  }

  return items;
}

const BUILTIN_BACKEND_LABELS = {
  auto: '自动',
  t3: 'T3 Code',
  claude: 'Claude Code',
  codex: 'Codex',
};

function getBackendDisplayLabel(backendId, registeredBackends = {}) {
  const id = String(backendId || '').trim().toLowerCase();
  if (!id) return '跟随档位';
  if (BUILTIN_BACKEND_LABELS[id]) return BUILTIN_BACKEND_LABELS[id];
  if (registeredBackends?.[id]?.label) return registeredBackends[id].label;
  return id;
}

function readInstalledAgentConsumers(env, fsImpl) {
  const toolsFile = typeof env?.TMIND_TOOLS_FILE === 'string' ? env.TMIND_TOOLS_FILE.trim() : '';
  if (!toolsFile || !fsImpl.existsSync(toolsFile)) return [];
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(toolsFile, 'utf-8'));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (t) =>
          t &&
          typeof t.id === 'string' &&
          t.id !== 'agent-cli' &&
          Array.isArray(t.consumes) &&
          t.consumes.includes('agent-cli')
      )
      .map((t) => {
        const meta =
          t.configMeta &&
          typeof t.configMeta === 'object' &&
          t.configMeta['agent-cli'] &&
          typeof t.configMeta['agent-cli'] === 'object'
            ? t.configMeta['agent-cli']
            : {};
        return {
          id: t.id,
          name: typeof t.name === 'string' && t.name.trim() ? t.name.trim() : t.id,
          category: typeof t.category === 'string' ? t.category : '',
          defaultProfile:
            typeof meta.defaultProfile === 'string' ? meta.defaultProfile.trim() : '',
          defaultBackend:
            typeof meta.defaultBackend === 'string' ? meta.defaultBackend.trim().toLowerCase() : '',
          allowedBackends: Array.isArray(meta.allowedBackends)
            ? meta.allowedBackends
                .map((b) => String(b || '').trim().toLowerCase())
                .filter(Boolean)
            : null,
        };
      });
  } catch {
    return [];
  }
}

async function buildDynamicConfigSchema(loaded, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const { config, registeredBackends = {} } = loaded;
  const models = await discoverLocalModels(config, deps, registeredBackends);

  const [hasT3, hasClaude, hasCodex] = await Promise.all([
    isBinaryAvailable('t3', deps),
    isBinaryAvailable('claude', deps),
    isBinaryAvailable('codex', deps),
  ]);

  const backendIds = ['t3', 'claude', 'codex', ...Object.keys(registeredBackends)];
  const availableSet = new Set();
  if (hasT3) availableSet.add('t3');
  if (hasClaude) availableSet.add('claude');
  if (hasCodex) availableSet.add('codex');
  for (const [id, def] of Object.entries(registeredBackends)) {
    if (await isRegisteredBackendAvailable(def, deps)) {
      availableSet.add(id);
    }
  }

  const profileBackendOptions = [
    { label: '自动', value: 'auto' },
    ...backendIds.map((id) => ({
      label: getBackendDisplayLabel(id, registeredBackends),
      value: id,
    })),
  ];

  const modelsByBackend = {};
  for (const id of backendIds) {
    modelsByBackend[id] = [];
  }
  for (const item of models) {
    const b = item.backend || 't3';
    if (!modelsByBackend[b]) modelsByBackend[b] = [];
    modelsByBackend[b].push({ label: item.label, value: item.value });
  }

  const modelOptionsByBackend = {
    auto: [
      { label: '默认模型', value: '' },
      ...models.map((m) => ({ label: m.label, value: m.value })),
    ],
  };

  for (const id of backendIds) {
    const list = modelsByBackend[id] || [];
    modelOptionsByBackend[id] = [{ label: '默认模型', value: '' }, ...list];
  }

  const levelOptions = [
    { label: '默认', value: '' },
    { label: 'low', value: 'low' },
    { label: 'medium', value: 'medium' },
    { label: 'high', value: 'high' },
    { label: 'xhigh', value: 'xhigh' },
  ];

  const profileOrder = ['coding', 'balanced', 'fast'];
  const allProfileKeys = [
    ...profileOrder.filter((k) => config.profiles[k]),
    ...Object.keys(config.profiles).filter((k) => !profileOrder.includes(k)),
  ];

  const profileShortLabels = {
    coding: '强推理',
    balanced: '均衡',
    fast: '轻量快速',
  };

  const profileRows = allProfileKeys.map((key) => ({
    id: key,
    label: profileShortLabels[key] || config.profiles[key]?.label || key,
    meta: key,
  }));

  const profileValues = {};
  for (const key of allProfileKeys) {
    const prof = config.profiles[key];
    const rowBackend = prof.backend || 'auto';
    profileValues[key] = {
      backend: rowBackend,
      model: formatProfileModelValue(prof, registeredBackends),
      level: extractProfileLevel(prof),
    };
  }

  const callerModeOptions = [
    ...allProfileKeys.map((key) => ({
      label: profileShortLabels[key] || config.profiles[key]?.label || key,
      value: key,
    })),
    { label: '自定义', value: 'custom' },
  ];

  // Discover installed plugins consuming agent-cli, plus any existing configured callers
  const installedConsumers = readInstalledAgentConsumers(env, fsImpl);
  const consumerMap = new Map();
  for (const consumer of installedConsumers) {
    consumerMap.set(consumer.id, consumer);
  }

  const fallbackCallers = new Set([
    ...Object.keys(config.callerDefaults || {}),
    ...Object.keys(config.callerOverrides || {}),
  ]);
  for (const callerId of fallbackCallers) {
    if (consumerMap.has(callerId)) continue;
    // If TMIND_TOOLS_FILE was provided, only keep non-installed callers if user explicitly overrode them
    if (installedConsumers.length > 0 && !config.callerOverrides?.[callerId]) {
      continue;
    }
    consumerMap.set(callerId, {
      id: callerId,
      name: callerId,
      category: '',
      defaultProfile: config.callerDefaults?.[callerId] || '',
      defaultBackend: '',
      allowedBackends: null,
    });
  }

  const callerList = Array.from(consumerMap.values()).sort((a, b) =>
    a.name.localeCompare(b.name, 'zh-CN')
  );

  const callerRows = [];
  const callerValues = {};

  for (const consumer of callerList) {
    const id = consumer.id;
    const hasConfiguredDefault = Boolean(config.callerDefaults?.[id]);
    const profileName =
      config.callerDefaults?.[id] ||
      (consumer.defaultProfile && config.profiles[consumer.defaultProfile]
        ? consumer.defaultProfile
        : config.defaultProfile || 'balanced');
    const targetProfile = config.profiles[profileName];

    const override = config.callerOverrides?.[id] || null;
    const allowed = consumer.allowedBackends;

    let lockedColumns;
    let allowedOptions;
    let rowMode = profileName;
    let rowBackend = '';
    let rowModel = '';
    let rowLevel = '';

    if (allowed && allowed.length === 1) {
      const fixedBackend = allowed[0];
      lockedColumns = {
        backend: getBackendDisplayLabel(fixedBackend, registeredBackends),
      };
    } else if (allowed && allowed.length > 1) {
      allowedOptions = {
        backend: allowed,
      };
    }

    if (override) {
      rowMode = 'custom';
      rowBackend =
        (allowed && allowed.length === 1 ? allowed[0] : '') ||
        override.backend ||
        targetProfile?.backend ||
        'auto';
      rowModel = formatRowModelValue(override, rowBackend);
      rowLevel = extractProfileLevel(override);
    } else if (
      !hasConfiguredDefault &&
      consumer.defaultBackend &&
      isValidBackendName(consumer.defaultBackend, registeredBackends) &&
      targetProfile?.backend !== consumer.defaultBackend
    ) {
      rowMode = 'custom';
      rowBackend = consumer.defaultBackend;
    } else if (
      allowed &&
      allowed.length === 1 &&
      targetProfile?.backend &&
      targetProfile.backend !== 'auto' &&
      targetProfile.backend !== allowed[0]
    ) {
      rowMode = 'custom';
      rowBackend = allowed[0];
    }

    callerRows.push({
      id,
      label: consumer.name,
      meta: id,
      ...(lockedColumns ? { lockedColumns } : {}),
      ...(allowedOptions ? { allowedOptions } : {}),
    });

    callerValues[id] = {
      mode: rowMode,
      backend: rowBackend,
      model: rowModel,
      level: rowLevel,
    };
  }

  const params = [
    {
      key: 'profiles',
      label: '全局档位',
      type: 'table',
      columns: [
        {
          key: 'backend',
          label: 'Agent 后端',
          type: 'select',
          width: '120px',
          options: profileBackendOptions,
        },
        {
          key: 'model',
          label: '模型',
          type: 'select',
          width: 'minmax(180px, 1.75fr)',
          dependsOn: 'backend',
          optionsByDependsOn: modelOptionsByBackend,
        },
        {
          key: 'level',
          label: '强度',
          type: 'select',
          width: '84px',
          options: levelOptions,
        },
      ],
      rows: profileRows,
    },
  ];

  if (callerRows.length > 0) {
    params.push({
      key: 'callers',
      label: '插件分配',
      type: 'table',
      columns: [
        {
          key: 'mode',
          label: '配置方式',
          type: 'select',
          width: '108px',
          options: callerModeOptions,
        },
        {
          key: 'backend',
          label: 'Agent 后端',
          type: 'select',
          width: '120px',
          options: profileBackendOptions,
          editableWhen: { field: 'mode', equals: 'custom' },
          inheritDisplay: {
            tableKey: 'profiles',
            rowField: 'mode',
            sourceColumnKey: 'backend',
          },
          seedFromInheritOnEnable: true,
        },
        {
          key: 'model',
          label: '模型',
          type: 'select',
          width: 'minmax(180px, 1.75fr)',
          dependsOn: 'backend',
          optionsByDependsOn: modelOptionsByBackend,
          editableWhen: { field: 'mode', equals: 'custom' },
          inheritDisplay: {
            tableKey: 'profiles',
            rowField: 'mode',
            sourceColumnKey: 'model',
            emptyLabel: '默认模型',
          },
          seedFromInheritOnEnable: true,
        },
        {
          key: 'level',
          label: '强度',
          type: 'select',
          width: '84px',
          options: levelOptions,
          editableWhen: { field: 'mode', equals: 'custom' },
          inheritDisplay: {
            tableKey: 'profiles',
            rowField: 'mode',
            sourceColumnKey: 'level',
            emptyLabel: '默认',
          },
          seedFromInheritOnEnable: true,
        },
      ],
      rows: callerRows,
    });
  }

  return {
    __tmindConfigSchema: true,
    params,
    values: {
      profiles: profileValues,
      ...(callerRows.length > 0 ? { callers: callerValues } : {}),
    },
    availableBackends: Array.from(availableSet),
  };
}

async function handleModels(parsedArgs, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const { flags } = parsedArgs;

  const { config, registeredBackends } = loadConfig({
    fs: fsImpl,
    env,
    homeDir: deps.homeDir,
    configPath: deps.configPath,
  });

  const models = await discoverLocalModels(config, deps, registeredBackends);

  if (flags.format === 'options') {
    const opts = [];
    if (flags['include-empty']) {
      opts.push({
        label: String(flags['empty-label'] || '跟随档位默认'),
        value: '',
      });
    }
    for (const item of models) {
      opts.push({ label: item.label, value: item.value });
    }
    stdoutWrite(`${JSON.stringify(opts, null, 2)}\n`);
    return 0;
  }

  if (flags.json) {
    stdoutWrite(`${JSON.stringify({ models }, null, 2)}\n`);
    return 0;
  }

  if (models.length === 0) {
    stdoutWrite('未探测到可用模型。\n');
    return 0;
  }
  stdoutWrite(`${models.map((m) => `${m.value}  (${m.label})`).join('\n')}\n`);
  return 0;
}

function handleProfiles(parsedArgs, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const { flags } = parsedArgs;

  const { configPath, exists, config, registeredBackends } = loadConfig({
    fs: fsImpl,
    env,
    homeDir: deps.homeDir,
    configPath: deps.configPath,
  });

  const items = Object.entries(config.profiles).map(([name, profile]) => {
    const callers = Object.entries(config.callerDefaults || {})
      .filter(([, p]) => p === name)
      .map(([c]) => c);
    return {
      name,
      label: profile.label || name,
      backend: profile.backend,
      provider: profile.provider || '',
      model: profile.model || '',
      options: profile.options || {},
      isDefault: config.defaultProfile === name,
      callers,
    };
  });

  if (flags.format === 'options') {
    const profileOptions = items.map((item) => {
      const level = extractProfileLevel(item);
      const detailParts = [item.model, level].filter(Boolean);
      const suffix = detailParts.length > 0 ? ` · ${detailParts.join(' · ')}` : '';
      return {
        label: `${item.label}${suffix}`,
        value: item.name,
      };
    });

    if (flags['no-default']) {
      stdoutWrite(`${JSON.stringify(profileOptions, null, 2)}\n`);
      return 0;
    }

    const caller = typeof flags.caller === 'string' ? flags.caller.trim() : '';
    const effective = resolveExecutionConfig({ caller }, config, env, registeredBackends);
    const backendTag =
      effective.backend && effective.backend !== 'auto'
        ? getBackendDisplayLabel(effective.backend, registeredBackends)
        : '';
    const defaultSummary = effective.model
      ? `${effective.profile} · ${effective.model}`
      : [effective.profile, backendTag].filter(Boolean).join(' · ');

    const optionsList = [
      { label: `默认（${defaultSummary}）`, value: '' },
      ...profileOptions,
    ];
    stdoutWrite(`${JSON.stringify(optionsList, null, 2)}\n`);
    return 0;
  }

  if (flags.json) {
    stdoutWrite(`${JSON.stringify({ configPath, exists, defaultProfile: config.defaultProfile, profiles: items }, null, 2)}\n`);
    return 0;
  }

  const lines = [`配置文件: ${configPath}${exists ? '' : '（尚未创建，当前使用内置默认）'}`, ''];
  for (const item of items) {
    const target = item.model
      ? `${item.backend}:${item.provider ? `${item.provider}/` : ''}${item.model}`
      : `${item.backend}（跟随后端默认模型）`;
    const optPairs = Object.entries(item.options).map(([k, v]) => `${k}=${v}`).join(', ');
    const callerText = item.callers.length > 0 ? `  ← [${item.callers.join(', ')}]` : '';
    lines.push(
      `- ${item.name}${item.isDefault ? ' (default)' : ''}: ${item.label}\n    ${target}${optPairs ? ` (${optPairs})` : ''}${callerText}`
    );
  }
  stdoutWrite(`${lines.join('\n')}\n`);
  return 0;
}

async function handleConfig(parsedArgs, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));
  const { positionals, flags, options } = parsedArgs;
  const action = (positionals[0] || 'show').toLowerCase();

  const loaded = loadConfig({
    fs: fsImpl,
    env,
    homeDir: deps.homeDir,
    configPath: deps.configPath,
  });

  if (action === 'path') {
    stdoutWrite(`${loaded.configPath}\n`);
    return 0;
  }

  if (action === 'show') {
    stdoutWrite(
      `${JSON.stringify(
        {
          configPath: loaded.configPath,
          exists: loaded.exists,
          config: loaded.config,
        },
        null,
        2
      )}\n`
    );
    return 0;
  }

  if (action === 'init') {
    if (loaded.exists && !flags.force) {
      stderrWrite(`配置文件已存在: ${loaded.configPath}（如需覆盖请加 --force）\n`);
      return 1;
    }

    const starter = mergeWithBuiltinConfig(BUILTIN_CONFIG);
    const discovered = await discoverT3Threads(flags.cwd || process.cwd(), deps);
    if (discovered.length > 0) {
      const primary = discovered[0];
      if (primary.provider) {
        starter.defaultProvider = primary.provider;
        starter.profiles.coding.backend = 't3';
        starter.profiles.coding.provider = primary.provider;
        if (primary.model) {
          starter.profiles.coding.model = primary.model;
        }
        starter.profiles.balanced.backend = 't3';
        starter.profiles.balanced.provider = primary.provider;
        starter.profiles.fast.backend = 't3';
        starter.profiles.fast.provider = primary.provider;
      }
    }

    const saved = saveConfig(loaded.configPath, starter, fsImpl);
    if (flags.json) {
      stdoutWrite(`${JSON.stringify({ ok: true, configPath: loaded.configPath, config: saved }, null, 2)}\n`);
    } else {
      stdoutWrite(`已生成配置文件: ${loaded.configPath}\n`);
      if (discovered.length > 0) {
        stdoutWrite(
          `探测到本机 T3 近期模型: ${discovered.map((d) => `${d.provider}/${d.model}`).join(', ')}\n`
        );
      }
      stdoutWrite(`可使用 agent-cli config set <fast|balanced|coding> --provider <id> --model <slug> 按需调整各档位模型。\n`);
    }
    return 0;
  }

  if (action === 'set') {
    const profileName = String(positionals[1] || '').trim();
    if (!profileName) {
      stderrWrite('用法: agent-cli config set <profile> [--backend ...] [--provider ...] [--model ...] [--option k=v] [--label ...]\n');
      return 1;
    }

    const nextConfig = mergeWithBuiltinConfig(loaded.config, loaded.registeredBackends);
    const existing = nextConfig.profiles[profileName] || {
      label: profileName,
      backend: 'auto',
      provider: '',
      model: '',
      options: {},
    };

    const parsedSpec = parseModelSpec(
      flags.model !== undefined ? String(flags.model) : '',
      flags.provider !== undefined ? String(flags.provider) : '',
      flags.backend !== undefined ? String(flags.backend) : '',
      loaded.registeredBackends
    );

    const nextBackend = parsedSpec.backend || existing.backend;
    if (!isValidBackendName(nextBackend, loaded.registeredBackends)) {
      stderrWrite(`不支持的 --backend "${nextBackend}"\n`);
      return 1;
    }

    const nextProfile = {
      ...existing,
      backend: nextBackend,
      provider: flags['clear-provider']
        ? ''
        : parsedSpec.provider || (flags.provider !== undefined ? String(flags.provider).trim() : existing.provider),
      model: flags['clear-model']
        ? ''
        : parsedSpec.model || (flags.model !== undefined ? String(flags.model).trim() : existing.model),
      options: flags['clear-options']
        ? { ...options }
        : { ...(existing.options || {}), ...options },
      ...(flags.label ? { label: String(flags.label).trim() } : {}),
      ...(flags['custom-cmd'] ? { command: String(flags['custom-cmd']).trim() } : {}),
    };

    nextConfig.profiles[profileName] = nextProfile;
    const saved = saveConfig(loaded.configPath, nextConfig, fsImpl, loaded.registeredBackends);

    if (flags.json) {
      stdoutWrite(
        `${JSON.stringify({ ok: true, configPath: loaded.configPath, profile: profileName, value: saved.profiles[profileName] }, null, 2)}\n`
      );
    } else {
      stdoutWrite(`已更新档位 "${profileName}" (${loaded.configPath}):\n${JSON.stringify(saved.profiles[profileName], null, 2)}\n`);
    }
    return 0;
  }

  if (action === 'set-caller') {
    const caller = String(positionals[1] || '').trim();
    const profileName = String(positionals[2] || '').trim();
    if (!caller || !profileName) {
      stderrWrite('用法: agent-cli config set-caller <caller> <profile>\n');
      return 1;
    }
    const nextConfig = mergeWithBuiltinConfig(loaded.config, loaded.registeredBackends);
    if (!nextConfig.profiles[profileName]) {
      stderrWrite(`档位 "${profileName}" 不存在（可用: ${Object.keys(nextConfig.profiles).join(', ')}）\n`);
      return 1;
    }
    nextConfig.callerDefaults[caller] = profileName;
    const saved = saveConfig(loaded.configPath, nextConfig, fsImpl, loaded.registeredBackends);
    if (flags.json) {
      stdoutWrite(`${JSON.stringify({ ok: true, configPath: loaded.configPath, caller, profile: profileName }, null, 2)}\n`);
    } else {
      stdoutWrite(`已设置插件 "${caller}" 默认档位为 "${profileName}" (${loaded.configPath})\n`);
    }
    return 0;
  }

  if (action === 'read-form') {
    if (flags.schema) {
      const schemaPayload = await buildDynamicConfigSchema(loaded, deps);
      stdoutWrite(`${JSON.stringify(schemaPayload, null, 2)}\n`);
      return 0;
    }

    const caller = typeof flags.caller === 'string' ? flags.caller.trim() : '';
    if (caller) {
      const profileName =
        loaded.config.callerDefaults?.[caller] || loaded.config.defaultProfile || 'balanced';
      const override = loaded.config.callerOverrides?.[caller] || null;
      const callerForm = {
        profile: profileName,
        model: formatProfileModelValue(override, loaded.registeredBackends),
        level: extractProfileLevel(override),
      };
      stdoutWrite(`${JSON.stringify(callerForm, null, 2)}\n`);
      return 0;
    }

    const formValues = {
      codingModel: formatProfileModelValue(loaded.config.profiles.coding, loaded.registeredBackends),
      codingLevel: extractProfileLevel(loaded.config.profiles.coding),
      balancedModel: formatProfileModelValue(
        loaded.config.profiles.balanced,
        loaded.registeredBackends
      ),
      balancedLevel: extractProfileLevel(loaded.config.profiles.balanced),
      fastModel: formatProfileModelValue(loaded.config.profiles.fast, loaded.registeredBackends),
      fastLevel: extractProfileLevel(loaded.config.profiles.fast),
    };
    stdoutWrite(`${JSON.stringify(formValues, null, 2)}\n`);
    return 0;
  }

  if (action === 'write-form') {
    const nextConfig = mergeWithBuiltinConfig(loaded.config, loaded.registeredBackends);
    const providerDrivers = readT3ProviderDrivers(deps);

    if (flags.stdin) {
      const readStdin = deps.readStdin || defaultReadStdin;
      const rawText = await readStdin();
      let payload;
      try {
        payload = JSON.parse(String(rawText || '{}'));
      } catch (err) {
        stderrWrite(
          `解析配置 JSON 失败: ${err instanceof Error ? err.message : String(err)}\n`
        );
        return 1;
      }

      if (payload.profiles && typeof payload.profiles === 'object' && !Array.isArray(payload.profiles)) {
        for (const [profileName, row] of Object.entries(payload.profiles)) {
          if (!row || typeof row !== 'object') continue;
          const existing = nextConfig.profiles[profileName] || {
            label: profileName,
            backend: 'auto',
            provider: '',
            model: '',
            options: {},
          };
          nextConfig.profiles[profileName] = applyFormProfileUpdate(
            existing,
            row.model ?? '',
            row.level ?? '',
            row.backend ?? 'auto',
            loaded.registeredBackends,
            providerDrivers
          );
        }
      }

      if (payload.callers && typeof payload.callers === 'object' && !Array.isArray(payload.callers)) {
        const consumers = new Map(
          readInstalledAgentConsumers(env, fsImpl).map((c) => [c.id, c])
        );
        nextConfig.callerDefaults = { ...(nextConfig.callerDefaults || {}) };
        nextConfig.callerOverrides = { ...(nextConfig.callerOverrides || {}) };

        for (const [callerId, row] of Object.entries(payload.callers)) {
          const id = String(callerId || '').trim();
          if (!id || !row || typeof row !== 'object') continue;
          const rowMode = String(row.mode ?? row.profile ?? '').trim();
          const consumerMeta = consumers.get(id);
          const isSingleFixedBackend =
            consumerMeta?.allowedBackends && consumerMeta.allowedBackends.length === 1;

          if (rowMode && rowMode !== 'custom' && nextConfig.profiles[rowMode]) {
            nextConfig.callerDefaults[id] = rowMode;
            const targetProfile = nextConfig.profiles[rowMode];
            if (isSingleFixedBackend) {
              const fixed = consumerMeta.allowedBackends[0];
              if (targetProfile?.backend && targetProfile.backend !== 'auto' && targetProfile.backend !== fixed) {
                nextConfig.callerOverrides[id] = { backend: fixed };
              } else {
                delete nextConfig.callerOverrides[id];
              }
            } else {
              delete nextConfig.callerOverrides[id];
            }
            continue;
          }

          if (!nextConfig.callerDefaults[id]) {
            const fallbackProfile =
              consumerMeta?.defaultProfile && nextConfig.profiles[consumerMeta.defaultProfile]
                ? consumerMeta.defaultProfile
                : nextConfig.defaultProfile || 'balanced';
            nextConfig.callerDefaults[id] = fallbackProfile;
          }

          const targetProfileName =
            nextConfig.callerDefaults[id] || nextConfig.defaultProfile || 'balanced';
          const targetProfile = nextConfig.profiles[targetProfileName];

          let rowBackend = String(row.backend ?? '').trim().toLowerCase();
          if (isSingleFixedBackend) {
            rowBackend = consumerMeta.allowedBackends[0];
          } else if (!rowBackend) {
            rowBackend = 'auto';
          }

          const updatedOverride = applyCallerOverrideUpdate(
            nextConfig.callerOverrides[id] || null,
            targetProfile,
            row.model ?? '',
            row.level ?? '',
            rowBackend,
            loaded.registeredBackends,
            providerDrivers
          );
          if (updatedOverride) {
            nextConfig.callerOverrides[id] = updatedOverride;
          } else {
            delete nextConfig.callerOverrides[id];
          }
        }
      }

      const saved = saveConfig(loaded.configPath, nextConfig, fsImpl, loaded.registeredBackends);
      stdoutWrite(
        `${JSON.stringify({ ok: true, configPath: loaded.configPath, config: saved }, null, 2)}\n`
      );
      return 0;
    }

    const caller = typeof flags.caller === 'string' ? flags.caller.trim() : '';
    if (caller) {
      if (flags.profile !== undefined) {
        const nextProfileName = String(flags.profile).trim();
        if (nextProfileName) {
          if (!nextConfig.profiles[nextProfileName]) {
            stderrWrite(
              `档位 "${nextProfileName}" 不存在（可用: ${Object.keys(nextConfig.profiles).join(', ')}）\n`
            );
            return 1;
          }
          nextConfig.callerDefaults[caller] = nextProfileName;
        }
      }

      const targetProfileName =
        nextConfig.callerDefaults?.[caller] || nextConfig.defaultProfile || 'balanced';
      const targetProfile = nextConfig.profiles[targetProfileName];
      const existingOverride = nextConfig.callerOverrides?.[caller] || null;
      const nextModelSpec =
        flags.model !== undefined
          ? String(flags.model)
          : formatProfileModelValue(existingOverride, loaded.registeredBackends);
      const nextLevel =
        flags.level !== undefined ? String(flags.level) : extractProfileLevel(existingOverride);
      const nextBackend =
        flags.backend !== undefined
          ? String(flags.backend)
          : flags.model !== undefined && !nextModelSpec
            ? ''
            : existingOverride?.backend || '';
      const updatedOverride = applyCallerOverrideUpdate(
        existingOverride,
        targetProfile,
        nextModelSpec,
        nextLevel,
        nextBackend,
        loaded.registeredBackends,
        providerDrivers
      );
      nextConfig.callerOverrides = { ...(nextConfig.callerOverrides || {}) };
      if (updatedOverride) {
        nextConfig.callerOverrides[caller] = updatedOverride;
      } else {
        delete nextConfig.callerOverrides[caller];
      }

      const saved = saveConfig(loaded.configPath, nextConfig, fsImpl, loaded.registeredBackends);
      stdoutWrite(
        `${JSON.stringify(
          {
            ok: true,
            configPath: loaded.configPath,
            caller,
            profile: saved.callerDefaults?.[caller] || saved.defaultProfile,
            override: saved.callerOverrides?.[caller] || null,
          },
          null,
          2
        )}\n`
      );
      return 0;
    }

    if (flags['coding-model'] !== undefined || flags['coding-level'] !== undefined) {
      nextConfig.profiles.coding = applyFormProfileUpdate(
        nextConfig.profiles.coding,
        flags['coding-model'] ??
          formatProfileModelValue(nextConfig.profiles.coding, loaded.registeredBackends),
        flags['coding-level'] ?? extractProfileLevel(nextConfig.profiles.coding),
        undefined,
        loaded.registeredBackends,
        providerDrivers
      );
    }
    if (flags['balanced-model'] !== undefined || flags['balanced-level'] !== undefined) {
      nextConfig.profiles.balanced = applyFormProfileUpdate(
        nextConfig.profiles.balanced,
        flags['balanced-model'] ??
          formatProfileModelValue(nextConfig.profiles.balanced, loaded.registeredBackends),
        flags['balanced-level'] ?? extractProfileLevel(nextConfig.profiles.balanced),
        undefined,
        loaded.registeredBackends,
        providerDrivers
      );
    }
    if (flags['fast-model'] !== undefined || flags['fast-level'] !== undefined) {
      nextConfig.profiles.fast = applyFormProfileUpdate(
        nextConfig.profiles.fast,
        flags['fast-model'] ??
          formatProfileModelValue(nextConfig.profiles.fast, loaded.registeredBackends),
        flags['fast-level'] ?? extractProfileLevel(nextConfig.profiles.fast),
        undefined,
        loaded.registeredBackends,
        providerDrivers
      );
    }
    const saved = saveConfig(loaded.configPath, nextConfig, fsImpl, loaded.registeredBackends);
    stdoutWrite(`${JSON.stringify({ ok: true, configPath: loaded.configPath, config: saved }, null, 2)}\n`);
    return 0;
  }

  stderrWrite(`未知 config 操作: ${action}（可选: path | show | init | set | set-caller | read-form | write-form）\n`);
  return 1;
}

async function handleResolve(parsedArgs, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));
  const { flags, options } = parsedArgs;

  const loaded = loadConfig({
    fs: fsImpl,
    env,
    homeDir: deps.homeDir,
    configPath: deps.configPath,
  });

  let execCfg;
  try {
    execCfg = resolveExecutionConfig(
      {
        caller: flags.caller,
        profile: flags.profile,
        backend: flags.backend,
        provider: flags.provider,
        model: flags.model,
        options,
        customCmd: flags['custom-cmd'],
      },
      loaded.config,
      env,
      loaded.registeredBackends
    );
  } catch (err) {
    stderrWrite(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  let effectiveBackend = execCfg.backend;
  if (effectiveBackend === 'auto') {
    for (const candidate of ['t3', 'claude', 'codex']) {
      if (await isBinaryAvailable(candidate, deps)) {
        effectiveBackend = candidate;
        break;
      }
    }
  }

  const output = {
    caller: execCfg.caller,
    profile: execCfg.profile,
    profileSource: execCfg.profileSource,
    backend: execCfg.backend,
    effectiveBackend,
    backendLabel: getBackendDisplayLabel(effectiveBackend, loaded.registeredBackends),
    provider: execCfg.provider,
    model: execCfg.model,
    options: execCfg.options,
    level: extractProfileLevel(execCfg),
    customCmd: execCfg.customCmd,
  };

  if (flags.json) {
    stdoutWrite(`${JSON.stringify(output, null, 2)}\n`);
    return 0;
  }

  const target = [
    output.effectiveBackend,
    output.provider && output.model
      ? `${output.provider}/${output.model}`
      : output.model || '(default)',
  ].join(':');
  stdoutWrite(`${output.profile} -> ${target}\n`);
  return 0;
}

async function handleBackends(parsedArgs, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));
  const { positionals, flags } = parsedArgs;
  const action = (positionals[0] || 'list').toLowerCase();

  const loaded = loadConfig({
    fs: fsImpl,
    env,
    homeDir: deps.homeDir,
    configPath: deps.configPath,
  });

  if (action === 'list') {
    const items = [];
    for (const id of ['t3', 'claude', 'codex']) {
      items.push({
        id,
        label: BUILTIN_BACKEND_LABELS[id],
        builtin: true,
        available: await isBinaryAvailable(id, deps),
      });
    }
    for (const [id, def] of Object.entries(loaded.registeredBackends || {})) {
      items.push({
        id,
        label: def.label,
        builtin: false,
        available: await isRegisteredBackendAvailable(def, deps),
        hasCommand: Boolean(def.command),
        models: def.models || [],
      });
    }
    if (flags.json) {
      stdoutWrite(`${JSON.stringify({ backends: items }, null, 2)}\n`);
    } else {
      stdoutWrite(
        `${items.map((b) => `- ${b.id} (${b.label}) ${b.available ? '✓' : '✗'}${b.builtin ? '' : ' [ext]'}`).join('\n')}\n`
      );
    }
    return 0;
  }

  if (action === 'register') {
    let rawSpec = null;
    if (flags.stdin) {
      const readStdin = deps.readStdin || defaultReadStdin;
      rawSpec = JSON.parse(String((await readStdin()) || '{}'));
    } else if (flags.file) {
      rawSpec = JSON.parse(fsImpl.readFileSync(String(flags.file), 'utf-8'));
    } else {
      const id = String(positionals[1] || flags.id || '').trim();
      const models = typeof flags.models === 'string'
        ? flags.models.split(',').map((s) => s.trim()).filter(Boolean)
        : [];
      rawSpec = {
        id,
        label: flags.label || id,
        command: flags.command || '',
        checkCommand: flags['check-command'] || '',
        optionKey: flags['option-key'] || '',
        outputFormat: flags['output-format'] || '',
        models,
      };
    }

    const normalized = normalizeRegisteredBackend(rawSpec?.id || positionals[1], rawSpec);
    if (!normalized) {
      stderrWrite('后端描述无效：需要合法的 id（不能与内置 auto/t3/claude/codex/custom 冲突）\n');
      return 1;
    }
    const dir = getBackendsDir(loaded.configPath);
    fsImpl.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `${normalized.id}.json`);
    fsImpl.writeFileSync(filePath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf-8');
    stdoutWrite(`${JSON.stringify({ ok: true, filePath, backend: normalized }, null, 2)}\n`);
    return 0;
  }

  if (action === 'remove') {
    const id = String(positionals[1] || '').trim().toLowerCase();
    if (!id) {
      stderrWrite('用法: agent-cli backends remove <id>\n');
      return 1;
    }
    const filePath = path.join(getBackendsDir(loaded.configPath), `${id}.json`);
    if (fsImpl.existsSync(filePath)) {
      fsImpl.unlinkSync(filePath);
    }
    stdoutWrite(`${JSON.stringify({ ok: true, id }, null, 2)}\n`);
    return 0;
  }

  stderrWrite(`未知 backends 操作: ${action}（可选: list | register | remove）\n`);
  return 1;
}

async function handleDoctor(parsedArgs, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const { flags } = parsedArgs;

  const loaded = loadConfig({
    fs: fsImpl,
    env,
    homeDir: deps.homeDir,
    configPath: deps.configPath,
  });

  const backends = {};
  for (const bin of ['t3', 'claude', 'codex']) {
    backends[bin] = await isBinaryAvailable(bin, deps);
  }
  for (const [id, def] of Object.entries(loaded.registeredBackends || {})) {
    backends[id] = await isRegisteredBackendAvailable(def, deps);
  }

  const discoveredT3 = backends.t3
    ? await discoverT3Threads(flags.cwd || process.cwd(), deps)
    : [];

  const callers = Object.keys(loaded.config.callerDefaults || {});
  const callerResolution = {};
  for (const caller of callers) {
    callerResolution[caller] = resolveExecutionConfig(
      { caller },
      loaded.config,
      env,
      loaded.registeredBackends
    );
  }

  const report = {
    configPath: loaded.configPath,
    configExists: loaded.exists,
    backends,
    discoveredT3Models: discoveredT3,
    callerResolution,
  };

  if (flags.json) {
    stdoutWrite(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }

  const lines = [
    `配置文件: ${report.configPath}${report.configExists ? ' (已存在)' : ' (未创建，使用内置默认)'}`,
    `可用后端: ${Object.entries(backends)
      .map(([k, v]) => `${k}=${v ? '✓' : '✗'}`)
      .join('  ')}`,
  ];
  if (discoveredT3.length > 0) {
    lines.push(
      `T3 近期使用过的 provider/model:\n${discoveredT3
        .map((d) => `  - ${d.provider}/${d.model} (${d.count})`)
        .join('\n')}`
    );
  }
  lines.push('各插件默认生效配置:');
  for (const [caller, res] of Object.entries(callerResolution)) {
    const modelStr = res.model
      ? `${res.provider ? `${res.provider}/` : ''}${res.model}`
      : '后端默认模型';
    const optStr = Object.entries(res.options)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');
    lines.push(
      `  - ${caller.padEnd(18)} -> profile=${res.profile}  backend=${res.backend}  model=${modelStr}${optStr ? `  (${optStr})` : ''}`
    );
  }

  stdoutWrite(`${lines.join('\n')}\n`);
  return 0;
}

export async function runCli(argv, deps = {}) {
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));

  let parsedArgs;
  try {
    parsedArgs = parseArgs(argv);
  } catch (err) {
    stderrWrite(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  if (parsedArgs.subcommand === 'help') {
    stdoutWrite(formatHelp());
    return 0;
  }

  if (parsedArgs.subcommand === 'run' || parsedArgs.subcommand === 'start') {
    return await handleRunOrStart(parsedArgs.subcommand, parsedArgs, deps);
  }

  if (parsedArgs.subcommand === 'create') {
    return await handleCreate(parsedArgs, deps);
  }

  if (parsedArgs.subcommand === 'send') {
    return await handleSend(parsedArgs, deps);
  }

  if (parsedArgs.subcommand === 'profiles') {
    return handleProfiles(parsedArgs, deps);
  }

  if (parsedArgs.subcommand === 'models') {
    return await handleModels(parsedArgs, deps);
  }

  if (parsedArgs.subcommand === 'resolve') {
    return await handleResolve(parsedArgs, deps);
  }

  if (parsedArgs.subcommand === 'backends') {
    return await handleBackends(parsedArgs, deps);
  }

  if (parsedArgs.subcommand === 'config') {
    return await handleConfig(parsedArgs, deps);
  }

  if (parsedArgs.subcommand === 'doctor') {
    return await handleDoctor(parsedArgs, deps);
  }

  stderrWrite(`未知子命令: ${parsedArgs.subcommand}\n${formatHelp()}`);
  return 1;
}
