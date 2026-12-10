import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  BUILTIN_CONFIG,
  VALID_BACKENDS,
  loadConfig,
  mergeWithBuiltinConfig,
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
  fsImpl.writeFileSync(contextFilePath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf-8');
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

    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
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
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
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

export async function resolveBackend(requestedBackend, customCmd, deps) {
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
  if (mode === 'auto') {
    for (const candidate of ['t3', 'claude', 'codex']) {
      if (await isBinaryAvailable(candidate, deps)) {
        return candidate;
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

  const backend = await resolveBackend(request.backend, request.customCmd, deps);
  const baseEnv = { ...env };
  delete baseEnv.CLAUDECODE;

  const cwd = path.resolve(request.cwd || process.cwd());

  if (backend === 't3') {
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

    const startArgs = buildT3StartArgs({
      cwd,
      title: request.title,
      worktree: request.worktree,
      branch: request.branch,
      outputSchema: request.outputSchema,
      provider: request.provider,
      model: request.model,
      options: request.options,
    });

    const res = await execCmd('t3', startArgs, {
      cwd,
      env: baseEnv,
      stdinText: request.prompt,
      forwardStderr: Boolean(request.forwardStderr),
      timeoutMs,
      stderrWrite,
    });

    const parsed = parseT3Json(res.stdout);
    const metadata = extractThreadMetadata(parsed);
    let reply = extractReplyText(parsed);

    if ((!reply || !metadata.t3ThreadLink) && metadata.t3ThreadId) {
      const fallback = await fetchLatestT3ReplyFallback(metadata.t3ThreadId, execCmd, baseEnv);
      Object.assign(metadata, fallback.metadata);
      if (!reply && fallback.reply) {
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

  if (backend === 'custom') {
    const promptFile = path.join(os.tmpdir(), `agent-cli-prompt-${process.pid}-${Date.now()}.txt`);
    fsImpl.writeFileSync(promptFile, request.prompt, 'utf-8');
    try {
      const res = await execShell(request.customCmd, {
        cwd,
        env: {
          ...baseEnv,
          AGENT_CWD: cwd,
          AGENT_PROMPT: request.prompt,
          AGENT_PROMPT_FILE: promptFile,
          AGENT_MODE: request.mode,
          AGENT_PROFILE: request.profile || '',
          AGENT_CALLER: request.caller || '',
          AGENT_PROVIDER: request.provider || '',
          AGENT_MODEL: request.model || '',
        },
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
        backend: 'custom',
        profile: request.profile,
        provider: request.provider || '',
        model: request.model || '',
      };
    } finally {
      try {
        fsImpl.rmSync(promptFile, { force: true });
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
      env
    );
  } catch (err) {
    stderrWrite(`${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const defaultTimeoutMs = subcommand === 'start' ? 0 : 300_000;
  const timeoutMs = parseTimeoutMs(flags['timeout-ms'], defaultTimeoutMs);

  const cwd = (flags.cwd || process.cwd()).trim();
  const isJsonOutput = Boolean(flags.json);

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
        title: flags.title ? String(flags.title).trim() : '',
        worktree: flags.worktree ? String(flags.worktree).trim() : '',
        branch: flags.branch ? String(flags.branch).trim() : '',
        addDir: flags['add-dir'] ? String(flags['add-dir']).trim() : '',
        outputSchema: flags['output-schema'] ? String(flags['output-schema']).trim() : '',
        timeoutMs,
        forwardStderr: !isJsonOutput,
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

  const rawModelFlag = typeof flags.model === 'string' ? flags.model.trim() : '';
  if (rawModelFlag) {
    const parsedModelFlag = parseModelSpec(rawModelFlag);
    if (parsedModelFlag.backend && parsedModelFlag.backend !== 't3') {
      return emitFailure(
        `创建 T3 会话仅支持 T3 模型，不支持 "${parsedModelFlag.backend}" 模型: ${rawModelFlag}`
      );
    }
  }

  const loaded = loadConfig({ fs: fsImpl, env, homeDir: deps.homeDir, configPath: deps.configPath });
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
      env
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
  const rawMsg = flags.message ?? envInput ?? '';
  if (!String(rawMsg).trim()) {
    stderrWrite('缺少 --message 参数\n');
    return 1;
  }
  const message = composeMessage(String(rawMsg), flags['parent-output-file'], fsImpl);
  const baseEnv = { ...env };
  delete baseEnv.CLAUDECODE;

  const timeoutMs = parseTimeoutMs(flags['timeout-ms'], 0);
  const res = await execCmd('t3', ['thread', 'send', '--wait', '--json', threadId, '-'], {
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

function formatProfileModelValue(profile) {
  if (!profile) return '';
  const backend = String(profile.backend || 'auto').toLowerCase();
  const provider = String(profile.provider || '').trim();
  const model = String(profile.model || '').trim();
  if (!model) return '';
  if (backend === 'claude' || backend === 'codex') {
    return `${backend}:${model}`;
  }
  return provider ? `${provider}/${model}` : model;
}

function extractProfileLevel(profile) {
  const opts = profile?.options;
  if (!opts || typeof opts !== 'object') return '';
  return String(opts.thought_level || opts.effort || opts.reasoningEffort || '').trim();
}

function inferOptionKeyForProfile(backend, provider) {
  const b = String(backend || '').toLowerCase();
  const p = String(provider || '').toLowerCase();
  if (b === 'claude' || p.startsWith('claude')) return 'effort';
  if (b === 'codex' || p.startsWith('codex')) return 'reasoningEffort';
  if (p.startsWith('antigravity')) return 'thought_level';
  return '';
}

function applyFormProfileUpdate(existing, rawModelSpec, rawLevel) {
  const modelSpec = String(rawModelSpec ?? '').trim();
  const level = String(rawLevel ?? '').trim().toLowerCase();

  if (!modelSpec) {
    return {
      ...existing,
      backend: 'auto',
      provider: '',
      model: '',
      options: {},
    };
  }

  const parsed = parseModelSpec(modelSpec);
  const nextBackend = parsed.backend || (parsed.provider ? 't3' : existing.backend || 't3');
  const nextProvider = nextBackend === 't3' ? parsed.provider || existing.provider || '' : '';
  const nextModel = parsed.model || '';

  const nextOptions = {};
  if (level && level !== 'default') {
    const optKey = inferOptionKeyForProfile(nextBackend, nextProvider);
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

function applyCallerOverrideUpdate(existingOverride, targetProfile, rawModelSpec, rawLevel) {
  const modelSpec = String(rawModelSpec ?? '').trim();
  const level = String(rawLevel ?? '').trim().toLowerCase();
  const hasLevel = Boolean(level && level !== 'default');

  if (!modelSpec && !hasLevel) {
    return null;
  }

  if (!modelSpec) {
    const optKey =
      inferOptionKeyForProfile(targetProfile?.backend, targetProfile?.provider) || 'effort';
    return {
      options: { [optKey]: level },
    };
  }

  const parsed = parseModelSpec(modelSpec);
  const nextBackend = parsed.backend || (parsed.provider ? 't3' : existingOverride?.backend || 't3');
  const nextProvider = nextBackend === 't3' ? parsed.provider || existingOverride?.provider || '' : '';
  const nextModel = parsed.model || '';
  const nextOptions = {};
  if (hasLevel) {
    const optKey = inferOptionKeyForProfile(nextBackend, nextProvider) || 'effort';
    nextOptions[optKey] = level;
  }

  return {
    backend: nextBackend,
    ...(nextProvider ? { provider: nextProvider } : {}),
    model: nextModel,
    ...(Object.keys(nextOptions).length > 0 ? { options: nextOptions } : {}),
  };
}

export async function discoverLocalModels(config, deps = {}) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const homeDir = deps.homeDir || os.homedir();
  const userdataDir = deps.t3UserdataDir || getT3UserdataDir(env, homeDir);

  const items = [];
  const seen = new Set();

  const addItem = ({ value, label, source, favorite = false }) => {
    const v = String(value || '').trim();
    if (!v || seen.has(v)) return;
    seen.add(v);
    items.push({ value: v, label: String(label || v).trim(), source, favorite });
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
    const val = formatProfileModelValue(entry);
    if (!val) continue;
    const disp =
      entry.backend === 'claude'
        ? 'Claude CLI'
        : entry.backend === 'codex'
          ? 'Codex CLI'
          : getProviderDisplayName(entry.provider || '');
    addItem({
      value: val,
      label: disp ? `${disp} · ${entry.model}` : val,
      source: 'configured',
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
      });
    }
  }
  if (await isBinaryAvailable('codex', deps)) {
    for (const alias of ['gpt-5-mini', 'gpt-5']) {
      addItem({
        value: `codex:${alias}`,
        label: `Codex CLI · ${alias}`,
        source: 'codex-cli',
      });
    }
  }

  return items;
}

async function handleModels(parsedArgs, deps) {
  const fsImpl = deps.fs || fs;
  const env = deps.env || process.env;
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const { flags } = parsedArgs;

  const { config } = loadConfig({
    fs: fsImpl,
    env,
    homeDir: deps.homeDir,
    configPath: deps.configPath,
  });

  const models = await discoverLocalModels(config, deps);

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

  const { configPath, exists, config } = loadConfig({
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
    const effective = resolveExecutionConfig({ caller }, config, env);
    const defaultSummary = effective.model
      ? `${effective.profile} · ${effective.model}`
      : effective.profile;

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

    const nextConfig = mergeWithBuiltinConfig(loaded.config);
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
      flags.backend !== undefined ? String(flags.backend) : ''
    );

    const nextBackend = parsedSpec.backend || existing.backend;
    if (!VALID_BACKENDS.has(nextBackend)) {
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
    const saved = saveConfig(loaded.configPath, nextConfig, fsImpl);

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
    const nextConfig = mergeWithBuiltinConfig(loaded.config);
    if (!nextConfig.profiles[profileName]) {
      stderrWrite(`档位 "${profileName}" 不存在（可用: ${Object.keys(nextConfig.profiles).join(', ')}）\n`);
      return 1;
    }
    nextConfig.callerDefaults[caller] = profileName;
    const saved = saveConfig(loaded.configPath, nextConfig, fsImpl);
    if (flags.json) {
      stdoutWrite(`${JSON.stringify({ ok: true, configPath: loaded.configPath, caller, profile: profileName }, null, 2)}\n`);
    } else {
      stdoutWrite(`已设置插件 "${caller}" 默认档位为 "${profileName}" (${loaded.configPath})\n`);
    }
    return 0;
  }

  if (action === 'read-form') {
    const caller = typeof flags.caller === 'string' ? flags.caller.trim() : '';
    if (caller) {
      const profileName =
        loaded.config.callerDefaults?.[caller] || loaded.config.defaultProfile || 'balanced';
      const override = loaded.config.callerOverrides?.[caller] || null;
      const callerForm = {
        profile: profileName,
        model: formatProfileModelValue(override),
        level: extractProfileLevel(override),
      };
      stdoutWrite(`${JSON.stringify(callerForm, null, 2)}\n`);
      return 0;
    }

    const formValues = {
      codingModel: formatProfileModelValue(loaded.config.profiles.coding),
      codingLevel: extractProfileLevel(loaded.config.profiles.coding),
      balancedModel: formatProfileModelValue(loaded.config.profiles.balanced),
      balancedLevel: extractProfileLevel(loaded.config.profiles.balanced),
      fastModel: formatProfileModelValue(loaded.config.profiles.fast),
      fastLevel: extractProfileLevel(loaded.config.profiles.fast),
    };
    stdoutWrite(`${JSON.stringify(formValues, null, 2)}\n`);
    return 0;
  }

  if (action === 'write-form') {
    const nextConfig = mergeWithBuiltinConfig(loaded.config);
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
        flags.model !== undefined ? String(flags.model) : formatProfileModelValue(existingOverride);
      const nextLevel =
        flags.level !== undefined ? String(flags.level) : extractProfileLevel(existingOverride);
      const updatedOverride = applyCallerOverrideUpdate(
        existingOverride,
        targetProfile,
        nextModelSpec,
        nextLevel
      );
      nextConfig.callerOverrides = { ...(nextConfig.callerOverrides || {}) };
      if (updatedOverride) {
        nextConfig.callerOverrides[caller] = updatedOverride;
      } else {
        delete nextConfig.callerOverrides[caller];
      }

      const saved = saveConfig(loaded.configPath, nextConfig, fsImpl);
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
        flags['coding-model'] ?? formatProfileModelValue(nextConfig.profiles.coding),
        flags['coding-level'] ?? extractProfileLevel(nextConfig.profiles.coding)
      );
    }
    if (flags['balanced-model'] !== undefined || flags['balanced-level'] !== undefined) {
      nextConfig.profiles.balanced = applyFormProfileUpdate(
        nextConfig.profiles.balanced,
        flags['balanced-model'] ?? formatProfileModelValue(nextConfig.profiles.balanced),
        flags['balanced-level'] ?? extractProfileLevel(nextConfig.profiles.balanced)
      );
    }
    if (flags['fast-model'] !== undefined || flags['fast-level'] !== undefined) {
      nextConfig.profiles.fast = applyFormProfileUpdate(
        nextConfig.profiles.fast,
        flags['fast-model'] ?? formatProfileModelValue(nextConfig.profiles.fast),
        flags['fast-level'] ?? extractProfileLevel(nextConfig.profiles.fast)
      );
    }
    const saved = saveConfig(loaded.configPath, nextConfig, fsImpl);
    stdoutWrite(`${JSON.stringify({ ok: true, configPath: loaded.configPath, config: saved }, null, 2)}\n`);
    return 0;
  }

  stderrWrite(`未知 config 操作: ${action}（可选: path | show | init | set | set-caller | read-form | write-form）\n`);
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

  const discoveredT3 = backends.t3
    ? await discoverT3Threads(flags.cwd || process.cwd(), deps)
    : [];

  const callers = Object.keys(loaded.config.callerDefaults || {});
  const callerResolution = {};
  for (const caller of callers) {
    callerResolution[caller] = resolveExecutionConfig({ caller }, loaded.config, env);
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

  if (parsedArgs.subcommand === 'config') {
    return await handleConfig(parsedArgs, deps);
  }

  if (parsedArgs.subcommand === 'doctor') {
    return await handleDoctor(parsedArgs, deps);
  }

  stderrWrite(`未知子命令: ${parsedArgs.subcommand}\n${formatHelp()}`);
  return 1;
}
