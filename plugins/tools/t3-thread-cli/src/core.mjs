import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export function formatHelp() {
  return `t3-thread-cli — T3 Code 多轮线程交互 CLI

用法:
  t3-thread-cli start --cwd <dir> --prompt <text> [--worktree <base>] [--parent-output-file <path>]
  t3-thread-cli send --thread <threadId> --message <text> [--parent-output-file <path>]
`;
}

export function parseArgs(argv) {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === '-h' || subcommand === '--help' || subcommand === 'help') {
    return { subcommand: 'help', flags: {} };
  }

  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === '-h' || token === '--help') {
      return { subcommand: 'help', flags: {} };
    }
    if (!token.startsWith('--')) {
      throw new Error(`未知参数: ${token}`);
    }
    const eqIndex = token.indexOf('=');
    if (eqIndex > 2) {
      const key = token.slice(2, eqIndex);
      const val = token.slice(eqIndex + 1);
      flags[key] = val;
    } else {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (next === undefined) {
        throw new Error(`参数 --${key} 缺少值`);
      }
      flags[key] = next;
      i += 1;
    }
  }

  return { subcommand, flags };
}

export function composeMessage(primaryText, parentOutputFile) {
  const base = typeof primaryText === 'string' ? primaryText : '';
  if (!parentOutputFile) {
    return base;
  }
  try {
    if (fs.existsSync(parentOutputFile) && fs.statSync(parentOutputFile).isFile()) {
      const upstream = fs.readFileSync(parentOutputFile, 'utf-8').trim();
      if (upstream) {
        return `${base}\n\n---\n上游节点输出：\n${upstream}`;
      }
    }
  } catch {
    // Ignore unreadable parent output file
  }
  return base;
}

export function parseT3Json(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return undefined;

  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to tail JSON line/block extraction
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line.startsWith('{') || line.startsWith('[')) {
      try {
        return JSON.parse(line);
      } catch {
        // continue
      }
    }
  }

  if (trimmed.endsWith('}')) {
    let idx = trimmed.lastIndexOf('\n{');
    while (idx >= 0) {
      try {
        return JSON.parse(trimmed.slice(idx + 1));
      } catch {
        idx = trimmed.lastIndexOf('\n{', idx - 1);
      }
    }
  }

  return undefined;
}

export function extractThreadMetadata(data) {
  if (!data || typeof data !== 'object') {
    return {};
  }
  const thread =
    data.thread && typeof data.thread === 'object' ? data.thread : undefined;

  const threadId = pickNonEmptyString(data.threadId, data.id, thread?.threadId, thread?.id);
  const threadLink = pickNonEmptyString(data.link, thread?.link);
  const worktreePath = pickNonEmptyString(data.worktreePath, thread?.worktreePath);

  const metadata = {};
  if (threadId) metadata.t3ThreadId = threadId;
  if (threadLink) metadata.t3ThreadLink = threadLink;
  if (worktreePath) metadata.t3WorktreePath = worktreePath;
  return metadata;
}

function pickNonEmptyString(...values) {
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

function formatQuestionItem(item) {
  if (!item) return '';
  if (typeof item === 'string') return item.trim();
  if (typeof item !== 'object') return '';

  const text = pickNonEmptyString(item.question, item.prompt, item.title, item.text, item.message);
  const options = Array.isArray(item.options) ? item.options : [];
  const lines = [];
  if (text) lines.push(text);
  for (let i = 0; i < options.length; i += 1) {
    const opt = options[i];
    const label =
      typeof opt === 'string'
        ? opt.trim()
        : pickNonEmptyString(opt?.label, opt?.title, opt?.value);
    if (label) {
      lines.push(`  ${i + 1}. ${label}`);
    }
  }
  return lines.join('\n');
}

export function extractReplyText(data) {
  if (!data || typeof data !== 'object') {
    return '';
  }

  const direct = pickNonEmptyString(
    data.reply,
    data.text,
    data.message,
    data.response,
    data.result,
    data.answer
  );
  if (direct) {
    return direct;
  }

  if (data.output !== undefined && data.output !== null) {
    if (typeof data.output === 'string' && data.output.trim()) {
      return data.output.trim();
    }
    if (typeof data.output === 'object') {
      return JSON.stringify(data.output, null, 2);
    }
  }

  if (Array.isArray(data.messages)) {
    for (let i = data.messages.length - 1; i >= 0; i -= 1) {
      const msg = data.messages[i];
      if (!msg || typeof msg !== 'object') continue;
      if (msg.role === 'assistant') {
        const text = pickNonEmptyString(msg.text, msg.content, msg.message);
        if (text) return text;
      }
    }
  }

  const questionChunks = [];
  if (Array.isArray(data.questions)) {
    for (const q of data.questions) {
      const formatted = formatQuestionItem(q);
      if (formatted) questionChunks.push(formatted);
    }
  } else if (data.pendingQuestion || data.question || data.prompt || data.request) {
    const formatted = formatQuestionItem(
      data.pendingQuestion || data.question || data.prompt || data.request
    );
    if (formatted) questionChunks.push(formatted);
  }
  if (questionChunks.length > 0) {
    return questionChunks.join('\n\n');
  }

  const errText = pickNonEmptyString(data.error, data.error?.message);
  if (errText) {
    return errText;
  }

  return '';
}

export function writeContextFile(contextFilePath, metadata) {
  if (!contextFilePath || !metadata || Object.keys(metadata).length === 0) {
    return;
  }
  fs.mkdirSync(path.dirname(contextFilePath), { recursive: true });
  fs.writeFileSync(contextFilePath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf-8');
}

function runT3Process(args, options = {}) {
  const { cwd, stdinText, forwardStderr = true } = options;
  return new Promise((resolve, reject) => {
    const child = spawn('t3', args, {
      cwd: cwd || process.cwd(),
      env: process.env,
      stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf-8');
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf-8');
      stderr += text;
      if (forwardStderr) {
        process.stderr.write(text);
      }
    });

    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });

    if (stdinText !== undefined && child.stdin) {
      child.stdin.end(stdinText, 'utf-8');
    }
  });
}

async function fetchLatestReplyFallback(threadId, runner) {
  try {
    const showRes = await runner(['thread', 'show', threadId, '--messages', '4', '--json'], {
      forwardStderr: false,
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

export async function runCli(argv, deps = {}) {
  const runner = deps.runner || runT3Process;
  const stdoutWrite = deps.stdoutWrite || ((s) => process.stdout.write(s));
  const stderrWrite = deps.stderrWrite || ((s) => process.stderr.write(s));
  const contextFile = deps.contextFile ?? process.env.TMIND_CONTEXT_FILE;
  const envInput = deps.envInput ?? process.env.TMIND_INPUT;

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

  if (parsedArgs.subcommand === 'start') {
    const cwd = (parsedArgs.flags.cwd || process.cwd()).trim();
    const prompt = parsedArgs.flags.prompt ?? envInput ?? '';
    if (!prompt.trim()) {
      stderrWrite('缺少 --prompt 参数\n');
      return 1;
    }
    const message = composeMessage(prompt, parsedArgs.flags['parent-output-file']);

    // Ensure project is registered in T3 Code (best-effort)
    await runner(['project', 'add', cwd], { cwd, forwardStderr: false }).catch(() => {});

    const startArgs = ['thread', 'start', '--wait', '--json'];
    if (parsedArgs.flags.worktree?.trim()) {
      startArgs.push('--worktree', parsedArgs.flags.worktree.trim());
    }
    startArgs.push(cwd, '-');

    const res = await runner(startArgs, { cwd, stdinText: message });
    return await finalizeT3Response(res, {}, { runner, stdoutWrite, stderrWrite, contextFile });
  }

  if (parsedArgs.subcommand === 'send') {
    const threadId = (parsedArgs.flags.thread || '').trim();
    if (!threadId) {
      stderrWrite('缺少 --thread 参数\n');
      return 1;
    }
    const rawMsg = parsedArgs.flags.message ?? envInput ?? '';
    if (!rawMsg.trim()) {
      stderrWrite('缺少 --message 参数\n');
      return 1;
    }
    const message = composeMessage(rawMsg, parsedArgs.flags['parent-output-file']);

    const sendArgs = ['thread', 'send', '--wait', '--json', threadId, '-'];
    const res = await runner(sendArgs, { stdinText: message });
    return await finalizeT3Response(
      res,
      { t3ThreadId: threadId },
      { runner, stdoutWrite, stderrWrite, contextFile }
    );
  }

  stderrWrite(`未知子命令: ${parsedArgs.subcommand}\n${formatHelp()}`);
  return 1;
}

async function finalizeT3Response(res, seedMetadata, deps) {
  const { runner, stdoutWrite, contextFile } = deps;
  const parsed = parseT3Json(res.stdout);

  if (!parsed) {
    writeContextFile(contextFile, seedMetadata);
    if (res.stdout) {
      stdoutWrite(res.stdout.endsWith('\n') ? res.stdout : `${res.stdout}\n`);
    }
    return res.code;
  }

  const metadata = {
    ...seedMetadata,
    ...extractThreadMetadata(parsed),
  };

  let reply = extractReplyText(parsed);

  if ((!reply || !metadata.t3ThreadLink) && metadata.t3ThreadId) {
    const fallback = await fetchLatestReplyFallback(metadata.t3ThreadId, runner);
    Object.assign(metadata, fallback.metadata);
    if (!reply && fallback.reply) {
      reply = fallback.reply;
    }
  }

  writeContextFile(contextFile, metadata);

  if (reply) {
    stdoutWrite(reply.endsWith('\n') ? reply : `${reply}\n`);
  } else if (res.code === 2) {
    stdoutWrite('Agent 正在等待你的进一步回复。\n');
  }

  return res.code;
}
