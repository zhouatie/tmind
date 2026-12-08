#!/usr/bin/env node
import { spawn } from 'node:child_process';
import {
  EXIT_CODES,
  formatHelp,
  parseArgs,
  runCommand,
} from '../src/core.mjs';

function execGit(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: options.cwd || process.cwd(),
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (buf) => {
      const chunk = buf.toString('utf-8');
      stdout += chunk;
      if (options.forwardStdout) {
        process.stderr.write(chunk);
      }
    });

    child.stderr.on('data', (buf) => {
      const chunk = buf.toString('utf-8');
      stderr += chunk;
      if (options.forwardStderr) {
        process.stderr.write(chunk);
      }
    });

    child.on('error', (err) => {
      reject(new Error(`执行 git ${args.join(' ')} 失败: ${err.message}`));
    });

    child.on('close', (code) => {
      if (code === 0 || options.allowNonZero) {
        resolve({ stdout, stderr, exitCode: code ?? 1 });
        return;
      }
      const detail = (stderr || stdout).trim();
      reject(
        new Error(
          `git ${args.join(' ')} 退出码 ${code}${detail ? `: ${detail.slice(0, 800)}` : ''}`
        )
      );
    });
  });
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
    const { exitCode, result } = await runCommand(opts, {
      execGit,
      log: (line) => process.stderr.write(`${line}\n`),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(exitCode);
  } catch (err) {
    const payload = {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    process.stderr.write(`Error: ${payload.error}\n`);
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    process.exit(EXIT_CODES.ERROR);
  }
}

main();
