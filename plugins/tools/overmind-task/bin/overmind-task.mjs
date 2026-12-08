#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import {
  EXIT_CODES,
  formatHelp,
  formatMarkdownSummary,
  formatTextSummary,
  parseArgs,
  runCreateTask,
  stripAnsi,
} from '../src/core.mjs';

const execFileAsync = promisify(execFile);

function parseJsonLoose(text, label) {
  const trimmed = String(text || '').trim();
  if (!trimmed) {
    throw new Error(`${label}: empty output`);
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }
    throw new Error(`${label}: invalid JSON output: ${stripAnsi(trimmed.slice(0, 300))}`);
  }
}

async function execGit(args, cwd) {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: 30_000,
      maxBuffer: 5 * 1024 * 1024,
    });
    return stdout;
  } catch (err) {
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : '';
    throw new Error(`git ${args.join(' ')} failed: ${stderr || err.message}`);
  }
}

function execCmd(bin, args, options = {}) {
  return new Promise((resolve, reject) => {
    const hasStdin = typeof options.input === 'string';
    const child = spawn(bin, args, {
      cwd: options.cwd || process.cwd(),
      env: options.env || process.env,
      stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timeoutMs = options.timeoutMs || 180_000;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      reject(new Error(`${bin} ${args.join(' ')} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (buf) => {
      stdout += buf.toString('utf8');
    });

    child.stderr.on('data', (buf) => {
      const chunk = buf.toString('utf8');
      stderr += chunk;
      if (options.forwardStderr) {
        process.stderr.write(chunk);
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`执行 ${bin} 失败: ${err.message}`));
    });

    if (hasStdin && child.stdin) {
      child.stdin.on('error', () => {
        // ignore EPIPE
      });
      child.stdin.end(options.input, 'utf8');
    }

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0 || options.allowNonZero) {
        resolve({ stdout, stderr, exitCode: code ?? 1 });
        return;
      }
      const detail = stripAnsi((stderr || stdout).trim());
      reject(
        new Error(
          `${bin} ${args.join(' ')} 退出码 ${code}${detail ? `: ${detail.slice(0, 1000)}` : ''}`
        )
      );
    });
  });
}

function execShell(command, options = {}) {
  if (process.platform === 'win32') {
    return execCmd('cmd.exe', ['/d', '/s', '/c', command], options);
  }
  const shell = process.env.SHELL || '/bin/sh';
  return execCmd(shell, ['-lc', command], options);
}

async function hasCommand(cmd) {
  try {
    const checker = process.platform === 'win32' ? 'where' : 'which';
    await execFileAsync(checker, [cmd], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

async function checkMwsAuth() {
  try {
    const { stdout } = await execFileAsync('mws', ['auth', 'status', '--format', 'json'], {
      timeout: 30_000,
      maxBuffer: 5 * 1024 * 1024,
    });
    return parseJsonLoose(stdout, 'mws auth status');
  } catch (err) {
    const stdout = typeof err.stdout === 'string' ? err.stdout.trim() : '';
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : '';
    if (stdout.includes('{')) {
      try {
        return parseJsonLoose(stdout, 'mws auth status');
      } catch {
        // fall through
      }
    }
    throw new Error(`mws auth status failed: ${stripAnsi(stderr || stdout || err.message)}`);
  }
}

async function callMws(service, method, payload = {}, reason = 'overmind-task') {
  const args = ['--env', 'online', service, method, '--reason', reason];
  if (payload.dryRun) {
    args.push('--dry-run');
  }
  if (payload.json !== undefined) {
    args.push('--json', JSON.stringify(payload.json));
  }
  if (payload.params !== undefined) {
    args.push('--params', JSON.stringify(payload.params));
  }
  args.push('--format', 'json');

  try {
    const { stdout } = await execFileAsync('mws', args, {
      timeout: 120_000,
      maxBuffer: 20 * 1024 * 1024,
    });
    return parseJsonLoose(stdout, `mws ${service} ${method}`);
  } catch (err) {
    const stdout = typeof err.stdout === 'string' ? err.stdout.trim() : '';
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : '';
    if (stdout.startsWith('{')) {
      try {
        const parsed = JSON.parse(stdout);
        if (parsed && typeof parsed.code === 'number') {
          return parsed;
        }
        if (parsed?.error?.message) {
          throw new Error(`mws ${service} ${method}: ${parsed.error.message}`);
        }
      } catch (parseErr) {
        if (parseErr instanceof Error && parseErr.message.startsWith('mws ')) {
          throw parseErr;
        }
      }
    }
    throw new Error(`mws ${service} ${method} failed: ${stripAnsi(stderr || stdout || err.message)}`);
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n\n${formatHelp()}`);
    process.exit(EXIT_CODES.INVALID_INPUT);
  }

  if (opts.help) {
    process.stdout.write(formatHelp());
    process.exit(EXIT_CODES.OK);
  }

  try {
    const { exitCode, result } = await runCreateTask(opts, {
      execGit,
      execCmd,
      execShell,
      hasCommand,
      checkMwsAuth,
      callMws,
      readFile: (p) => readFile(p, 'utf8'),
      log: (line) => process.stderr.write(`${line}\n`),
    });

    if (opts.format === 'text') {
      process.stdout.write(`${formatTextSummary(result)}\n`);
    } else if (opts.format === 'markdown') {
      process.stdout.write(`${formatMarkdownSummary(result)}\n`);
    } else {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
    process.exit(exitCode);
  } catch (err) {
    const exitCode =
      err && typeof err.exitCode === 'number' ? err.exitCode : EXIT_CODES.ERROR;
    const payload = {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      ...(Array.isArray(err?.matches) ? { matches: err.matches } : {}),
    };
    process.stderr.write(`Error: ${payload.error}\n`);
    if (opts.format === 'json') {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    }
    process.exit(exitCode);
  }
}

main();
