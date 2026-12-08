#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  EXIT_CODES,
  PopoAuthError,
  formatHelp,
  parseArgs,
  runCreateBugbash,
  stripAnsi,
} from '../src/core.mjs';

const execFileAsync = promisify(execFile);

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

async function callPopo(method, params = {}) {
  const args = ['popo', method];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    args.push(`${key}=${String(value)}`);
  }
  try {
    const { stdout } = await execFileAsync('popo-cli', args, {
      timeout: 120_000,
      maxBuffer: 20 * 1024 * 1024,
    });
    return parseJsonLoose(stdout, `popo-cli ${method}`);
  } catch (err) {
    const stdout = typeof err.stdout === 'string' ? err.stdout.trim() : '';
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : '';
    if (stdout.includes('{')) {
      try {
        return parseJsonLoose(stdout, `popo-cli ${method}`);
      } catch {
        // fall through to generic error
      }
    }
    if (stderr.includes('{')) {
      try {
        return parseJsonLoose(stderr, `popo-cli ${method}`);
      } catch {
        // fall through to generic error
      }
    }
    throw new Error(`popo-cli ${method} failed: ${stripAnsi(stderr || stdout || err.message)}`);
  }
}

async function refreshPopoAuth() {
  try {
    await execFileAsync('popo-cli', ['auth', 'refresh'], {
      timeout: 60_000,
      maxBuffer: 5 * 1024 * 1024,
    });
  } catch (err) {
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : '';
    const stdout = typeof err.stdout === 'string' ? err.stdout.trim() : '';
    throw new PopoAuthError(
      'FABRIC_EXPIRED',
      `popo-cli auth refresh failed: ${stripAnsi(stderr || stdout || err.message)}。请执行 popo-cli auth login 重新登录`
    );
  }
}

async function mwsUpdate() {
  await execFileAsync('mws', ['update'], {
    timeout: 60_000,
    maxBuffer: 10 * 1024 * 1024,
  });
}

async function callMws(service, method, payload = {}, reason = 'bugbash-doc lookup') {
  const args = ['--env', 'online', service, method, '--reason', reason];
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

async function withTempFile(prefix, ext, content, fn) {
  const tmpPath = join(tmpdir(), `${prefix}${randomUUID()}${ext}`);
  await writeFile(tmpPath, content, { encoding: 'utf8' });
  try {
    return await fn(tmpPath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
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
    const { exitCode, result } = await runCreateBugbash(opts, {
      execGit,
      callPopo,
      refreshPopoAuth,
      callMws,
      mwsUpdate,
      withTempFile,
      readFile: (p) => readFile(p, 'utf8'),
      log: (line) => process.stderr.write(`${line}\n`),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(exitCode);
  } catch (err) {
    const exitCode =
      err instanceof PopoAuthError && typeof err.exitCode === 'number'
        ? err.exitCode
        : EXIT_CODES.ERROR;
    const payload = {
      ok: false,
      status: 'error',
      code: err instanceof PopoAuthError ? err.authCode : 'ERROR',
      error: err instanceof Error ? err.message : String(err),
    };
    process.stderr.write(`Error: ${payload.error}\n`);
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    process.exit(exitCode);
  }
}

main();
