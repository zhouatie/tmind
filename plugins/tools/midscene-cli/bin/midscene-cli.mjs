#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { EXIT_CODES, formatHelp, parseArgs, runCommand } from '../src/core.mjs';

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
    let timedOut = false;
    let timer = null;

    if (typeof options.timeoutMs === 'number' && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore kill error
        }
      }, options.timeoutMs);
    }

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
      if (timer) clearTimeout(timer);
      reject(new Error(`执行 ${bin} ${args.join(' ')} 失败: ${err.message}`));
    });

    if (hasStdin && child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE if process closes stdin early
      });
      child.stdin.end(options.input, 'utf-8');
    }

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`执行 ${bin} ${args.join(' ')} 超时`));
        return;
      }
      if (code === 0 || options.allowNonZero) {
        resolve({ stdout, stderr, exitCode: code ?? 1 });
        return;
      }
      const detail = (stderr || stdout).trim();
      reject(
        new Error(
          `${bin} ${args.join(' ')} 退出码 ${code}${detail ? `: ${detail.slice(0, 1200)}` : ''}`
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
      execCmd,
      execShell,
      log: (line) => process.stderr.write(`${line}\n`),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(exitCode);
  } catch (err) {
    const exitCode =
      typeof err?.exitCode === 'number' ? err.exitCode : EXIT_CODES.RUN_FAILED;
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[midscene-cli] 错误: ${message}\n`);
    process.stdout.write(
      `${JSON.stringify({ status: 'failed', error: message, exitCode }, null, 2)}\n`
    );
    process.exit(exitCode);
  }
}

main();
