#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { EXIT_CODES, formatHelp, parseArgs, runPretestDeploy, stripAnsi } from '../src/core.mjs';

const execFileAsync = promisify(execFile);

async function execGit(args, cwd) {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd,
      timeout: 60_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    return stdout;
  } catch (err) {
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : '';
    throw new Error(`git ${args.join(' ')} failed: ${stderr || err.message}`);
  }
}

async function callMws(service, method, payload, reason) {
  const args = [
    '--env',
    'online',
    service,
    method,
    '--reason',
    reason,
    '--json',
    JSON.stringify(payload),
    '--format',
    'json',
  ];
  try {
    const { stdout } = await execFileAsync('mws', args, {
      timeout: 120_000,
      maxBuffer: 20 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  } catch (err) {
    const stdout = typeof err.stdout === 'string' ? err.stdout.trim() : '';
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : '';
    // mws sometimes writes structured JSON error payload to stdout even on non-zero exit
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    const { exitCode, result } = await runPretestDeploy(opts, {
      execGit,
      callMws,
      sleep,
      log: (line) => process.stderr.write(`${line}\n`),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(exitCode);
  } catch (err) {
    const payload = {
      ok: false,
      env: 'PRETEST',
      status: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
    process.stderr.write(`Error: ${payload.error}\n`);
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    process.exit(EXIT_CODES.ERROR);
  }
}

main();
