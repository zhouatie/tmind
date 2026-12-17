import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export const DEFAULT_SERVER_PORT = 5456;

export function getTmindHome(): string {
  const custom = process.env.TMIND_HOME?.trim();
  return custom ? path.resolve(custom) : path.join(os.homedir(), '.tmind');
}

export function getGlobalToolsDir(): string {
  return path.join(getTmindHome(), 'tools');
}

export function getLocalToolsDir(cwd: string = process.cwd()): string {
  return path.join(cwd, '.tmind', 'tools');
}

export function getWorkflowsDir(): string {
  return path.join(getTmindHome(), 'workflows');
}

export function getTemplatesDir(): string {
  return path.join(getTmindHome(), 'templates');
}

export function getRunsDir(): string {
  return path.join(getTmindHome(), 'runs');
}

export function getUploadsDir(): string {
  return path.join(getTmindHome(), 'uploads');
}

export function getServerInfoFile(): string {
  return path.join(getTmindHome(), 'server.json');
}

export function ensureDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
}
