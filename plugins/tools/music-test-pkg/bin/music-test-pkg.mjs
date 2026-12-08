#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  EXIT_CODES,
  formatHelp,
  formatMarkdownSummary,
  formatTextSummary,
  parseArgs,
  runFetchPackages,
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

async function mwsUpdate() {
  await execFileAsync('mws', ['update'], {
    timeout: 60_000,
    maxBuffer: 10 * 1024 * 1024,
  });
}

async function callMws(service, method, payload = {}, reason = 'music-test-pkg lookup') {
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

async function writeHtml(htmlContent, targetPath) {
  const outPath = targetPath
    ? resolve(targetPath)
    : join(tmpdir(), `music-test-pkg-${Date.now()}.html`);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, htmlContent, { encoding: 'utf8' });
  return outPath;
}

async function openUrl(url) {
  if (process.platform === 'darwin') {
    await execFileAsync('open', [url], { timeout: 15_000 });
    return;
  }
  if (process.platform === 'win32') {
    await execFileAsync('cmd.exe', ['/c', 'start', '', url], { timeout: 15_000 });
    return;
  }
  await execFileAsync('xdg-open', [url], { timeout: 15_000 });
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
    const { exitCode, result } = await runFetchPackages(opts, {
      execGit,
      callMws,
      mwsUpdate,
      writeHtml,
      openUrl,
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
    const payload = {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    process.stderr.write(`Error: ${payload.error}\n`);
    if (opts.format === 'json') {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    }
    process.exit(EXIT_CODES.ERROR);
  }
}

main();
