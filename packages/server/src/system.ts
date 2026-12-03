import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface PickDirectoryResult {
  cancelled: boolean;
  path?: string;
  unsupported?: boolean;
}

export async function pickNativeDirectory(initialPath?: string): Promise<PickDirectoryResult> {
  if (process.platform === 'darwin') {
    const defaultLoc =
      initialPath && fs.existsSync(initialPath)
        ? ` default location POSIX file "${initialPath.replace(/"/g, '\\"')}"`
        : '';
    const script = `POSIX path of (choose folder with prompt "选择目录"${defaultLoc})`;
    try {
      const { stdout } = await execFileAsync('osascript', ['-e', script], {
        timeout: 120_000,
      });
      const chosen = stdout.trim().replace(/\/+$/, '') || '/';
      return { cancelled: false, path: chosen };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('-128') || message.toLowerCase().includes('cancel')) {
        return { cancelled: true };
      }
      return { cancelled: true };
    }
  }

  return { cancelled: true, unsupported: true };
}

export interface FsDirEntry {
  name: string;
  path: string;
}

export function listSubdirectories(inputPath?: string): {
  currentPath: string;
  parentPath: string | null;
  entries: FsDirEntry[];
} {
  let target = inputPath?.trim() || os.homedir();
  if (target.startsWith('~')) {
    target = path.join(os.homedir(), target.slice(1));
  }
  const resolved = path.resolve(target);

  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    const fallback = path.dirname(resolved);
    if (fs.existsSync(fallback) && fs.statSync(fallback).isDirectory()) {
      return listSubdirectories(fallback);
    }
    return { currentPath: os.homedir(), parentPath: path.dirname(os.homedir()), entries: [] };
  }

  const parent = path.dirname(resolved);
  const parentPath = parent === resolved ? null : parent;

  const entries: FsDirEntry[] = [];
  try {
    for (const dirent of fs.readdirSync(resolved, { withFileTypes: true })) {
      if (dirent.name.startsWith('.')) continue;
      if (dirent.isDirectory()) {
        entries.push({
          name: dirent.name,
          path: path.join(resolved, dirent.name),
        });
      }
    }
  } catch {
    // ignore permission denied directories
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));
  return { currentPath: resolved, parentPath, entries };
}
