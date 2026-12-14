#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
  EXIT_CODES,
  formatHelp,
  parseSmokeArgs,
  runSmokeTestcase,
} from '../src/core.mjs';

const execFileAsync = promisify(execFile);

async function execGit(args, cwd) {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: 30_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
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
    let timer;

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        resolve({
          exitCode: 124,
          stdout,
          stderr: `${stderr}\nCommand timed out after ${options.timeoutMs}ms`.trim(),
        });
      }, options.timeoutMs);
      timer.unref?.();
    }

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf-8');
    });
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf-8');
      stderr += text;
      if (options.forwardStderr) {
        process.stderr.write(text);
      }
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });
    if (hasStdin && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(options.input, 'utf-8');
    }
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (code === 0 || options.allowNonZero) {
        resolve({ stdout, stderr, exitCode: code ?? 1 });
        return;
      }
      reject(new Error(`${bin} exited with ${code}: ${(stderr || stdout).slice(0, 800)}`));
    });
  });
}

function execShell(cmd, options = {}) {
  const shell = process.env.SHELL || '/bin/sh';
  return execCmd(shell, ['-lc', cmd], options);
}

async function main() {
  let opts;
  try {
    opts = parseSmokeArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(EXIT_CODES.INVALID_INPUT);
  }

  if (opts.help) {
    process.stdout.write(`${formatHelp()}\n`);
    process.exit(EXIT_CODES.OK);
  }

  try {
    const { exitCode, result } = await runSmokeTestcase(opts, {
      execGit,
      execCmd,
      execShell,
      log: (line) => process.stderr.write(`${line}\n`),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(exitCode);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[smoke-testcase] 错误: ${message}\n`);
    process.stdout.write(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
    process.exit(EXIT_CODES.FAILED);
  }
}

main();
