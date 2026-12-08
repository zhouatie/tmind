import fs from 'node:fs';
import path from 'node:path';
import { exec, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { ensureDir, getGlobalToolsDir, getLocalToolsDir } from './paths.js';
import type { InstalledTool, ToolManifest, WorkflowNode } from './types.js';

const execAsync = promisify(exec);

const VALID_ID = /^[a-z0-9][a-z0-9-_]*$/i;

export function validateToolManifest(raw: unknown): ToolManifest {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Tool manifest must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !VALID_ID.test(obj.id.trim())) {
    throw new Error('Tool manifest requires a valid "id" (letters, digits, "-", "_")');
  }
  if (typeof obj.name !== 'string' || !obj.name.trim()) {
    throw new Error(`Tool "${obj.id}" requires a non-empty "name"`);
  }
  if (typeof obj.category !== 'string' || !obj.category.trim()) {
    throw new Error(`Tool "${obj.id}" requires a non-empty "category"`);
  }
  if (obj.mode !== 'oneshot' && obj.mode !== 'daemon') {
    throw new Error(`Tool "${obj.id}" requires "mode" to be "oneshot" or "daemon"`);
  }
  if (typeof obj.command !== 'string' || !obj.command.trim()) {
    throw new Error(`Tool "${obj.id}" requires a non-empty "command"`);
  }

  let followUp: ToolManifest['followUp'];
  if (obj.followUp !== undefined) {
    if (!obj.followUp || typeof obj.followUp !== 'object' || Array.isArray(obj.followUp)) {
      throw new Error(`Tool "${obj.id}" "followUp" must be an object`);
    }
    const rawFollowUp = obj.followUp as Record<string, unknown>;
    if (typeof rawFollowUp.command !== 'string' || !rawFollowUp.command.trim()) {
      throw new Error(`Tool "${obj.id}" "followUp" requires a non-empty "command"`);
    }
    followUp = {
      command: rawFollowUp.command,
      placeholder:
        typeof rawFollowUp.placeholder === 'string' ? rawFollowUp.placeholder : undefined,
      requiresContext: Array.isArray(rawFollowUp.requiresContext)
        ? rawFollowUp.requiresContext.filter(
            (x): x is string => typeof x === 'string' && x.trim().length > 0
          )
        : undefined,
    };
  }

  let cleanup: ToolManifest['cleanup'];
  if (obj.cleanup !== undefined) {
    if (!obj.cleanup || typeof obj.cleanup !== 'object' || Array.isArray(obj.cleanup)) {
      throw new Error(`Tool "${obj.id}" "cleanup" must be an object`);
    }
    const rawCleanup = obj.cleanup as Record<string, unknown>;
    if (typeof rawCleanup.command !== 'string' || !rawCleanup.command.trim()) {
      throw new Error(`Tool "${obj.id}" "cleanup" requires a non-empty "command"`);
    }
    const requiresContext = Array.isArray(rawCleanup.requiresContext)
      ? rawCleanup.requiresContext.filter(
          (x): x is string => typeof x === 'string' && x.trim().length > 0
        )
      : [];
    if (requiresContext.length === 0) {
      throw new Error(`Tool "${obj.id}" "cleanup" requires a non-empty "requiresContext" array`);
    }
    const confirmForceExitCodes = Array.isArray(rawCleanup.confirmForceExitCodes)
      ? rawCleanup.confirmForceExitCodes.filter(
          (x): x is number => typeof x === 'number' && Number.isInteger(x) && x > 0
        )
      : undefined;
    cleanup = {
      command: rawCleanup.command,
      forceCommand:
        typeof rawCleanup.forceCommand === 'string' && rawCleanup.forceCommand.trim()
          ? rawCleanup.forceCommand
          : undefined,
      requiresContext,
      cwd:
        typeof rawCleanup.cwd === 'string' && rawCleanup.cwd.trim()
          ? rawCleanup.cwd.trim()
          : undefined,
      resourceLabel:
        typeof rawCleanup.resourceLabel === 'string' && rawCleanup.resourceLabel.trim()
          ? rawCleanup.resourceLabel.trim()
          : undefined,
      confirmForceExitCodes:
        confirmForceExitCodes && confirmForceExitCodes.length > 0
          ? confirmForceExitCodes
          : undefined,
    };
  }

  const awaitInputExitCodes = Array.isArray(obj.awaitInputExitCodes)
    ? obj.awaitInputExitCodes.filter(
        (x): x is number => typeof x === 'number' && Number.isInteger(x) && x > 0
      )
    : undefined;

  return {
    id: obj.id.trim(),
    name: obj.name.trim(),
    description:
      typeof obj.description === 'string' && obj.description.trim()
        ? obj.description.trim()
        : undefined,
    category: obj.category.trim(),
    icon: typeof obj.icon === 'string' ? obj.icon.trim() : undefined,
    mode: obj.mode,
    applicableParents: Array.isArray(obj.applicableParents)
      ? obj.applicableParents.filter((x): x is string => typeof x === 'string')
      : ['*'],
    provides:
      obj.provides && typeof obj.provides === 'object' && !Array.isArray(obj.provides)
        ? Object.fromEntries(
            Object.entries(obj.provides as Record<string, unknown>).map(([k, v]) => [k, String(v)])
          )
        : undefined,
    externalUrl:
      typeof obj.externalUrl === 'string' && obj.externalUrl.trim()
        ? obj.externalUrl.trim()
        : undefined,
    titleTemplate: typeof obj.titleTemplate === 'string' ? obj.titleTemplate : undefined,
    params: Array.isArray(obj.params) ? (obj.params as ToolManifest['params']) : [],
    command: obj.command,
    awaitInputExitCodes:
      awaitInputExitCodes && awaitInputExitCodes.length > 0 ? awaitInputExitCodes : undefined,
    followUp,
    cleanup,
    readyPattern: typeof obj.readyPattern === 'string' ? obj.readyPattern : undefined,
    readyTimeoutMs: typeof obj.readyTimeoutMs === 'number' ? obj.readyTimeoutMs : undefined,
    checkCommand: typeof obj.checkCommand === 'string' ? obj.checkCommand : undefined,
    installCommand: typeof obj.installCommand === 'string' ? obj.installCommand : undefined,
  };
}

function readManifestsFromDir(dir: string, scope: 'global' | 'local'): InstalledTool[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results: InstalledTool[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    try {
      const content = fs.readFileSync(fullPath, 'utf-8');
      const manifest = validateToolManifest(JSON.parse(content));
      results.push({ manifest, sourcePath: fullPath, scope });
    } catch {
      // Ignore malformed files in scan so one bad manifest never breaks the registry
    }
  }
  return results;
}

export class ToolRegistry {
  private readonly workspaceCwd: string;

  constructor(workspaceCwd: string = process.cwd()) {
    this.workspaceCwd = workspaceCwd;
  }

  async listTools(options: { checkAvailability?: boolean } = {}): Promise<InstalledTool[]> {
    const map = new Map<string, InstalledTool>();

    for (const tool of readManifestsFromDir(getGlobalToolsDir(), 'global')) {
      map.set(tool.manifest.id, tool);
    }
    for (const tool of readManifestsFromDir(getLocalToolsDir(this.workspaceCwd), 'local')) {
      map.set(tool.manifest.id, tool);
    }

    const list = Array.from(map.values()).sort((a, b) =>
      a.manifest.category.localeCompare(b.manifest.category) ||
      a.manifest.name.localeCompare(b.manifest.name)
    );

    if (options.checkAvailability) {
      await Promise.all(
        list.map(async (item) => {
          item.available = await this.checkCliAvailable(item.manifest);
        })
      );
    }

    return list;
  }

  async getTool(id: string): Promise<InstalledTool | undefined> {
    const list = await this.listTools();
    return list.find((t) => t.manifest.id === id);
  }

  async installFromPath(targetPath: string): Promise<InstalledTool[]> {
    const resolved = path.resolve(targetPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Path not found: ${resolved}`);
    }

    const stat = fs.statSync(resolved);
    const files: string[] = [];

    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(resolved, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.json')) {
          files.push(path.join(resolved, entry.name));
        }
      }
      if (files.length === 0) {
        throw new Error(`No .json tool manifests found in directory: ${resolved}`);
      }
    } else {
      files.push(resolved);
    }

    const installed: InstalledTool[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf-8');
      const manifest = validateToolManifest(JSON.parse(content));
      installed.push(this.installManifest(manifest));
    }

    return installed;
  }

  installManifest(raw: unknown): InstalledTool {
    const manifest = validateToolManifest(raw);
    const globalDir = getGlobalToolsDir();
    ensureDir(globalDir);
    const destPath = path.join(globalDir, `${manifest.id}.json`);
    fs.writeFileSync(destPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf-8');
    return {
      manifest,
      sourcePath: destPath,
      scope: 'global',
    };
  }

  removeTool(id: string): boolean {
    const filePath = path.join(getGlobalToolsDir(), `${id}.json`);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
    return false;
  }

  async checkCliAvailable(manifest: ToolManifest): Promise<boolean> {
    if (!manifest.checkCommand) {
      return true;
    }
    const shell = process.env.SHELL || '/bin/zsh';
    try {
      await execAsync(manifest.checkCommand, {
        shell,
        timeout: 5000,
        env: process.env,
      });
      return true;
    } catch {
      return false;
    }
  }

  installToolCli(
    manifest: ToolManifest,
    onLog?: (chunk: string) => void
  ): Promise<{ ok: boolean; exitCode: number | null; output: string }> {
    if (!manifest.installCommand) {
      return Promise.resolve({
        ok: false,
        exitCode: 1,
        output: `Tool "${manifest.id}" does not declare an installCommand.`,
      });
    }

    const shell = process.env.SHELL || '/bin/zsh';
    return new Promise((resolve) => {
      const child = spawn(shell, ['-c', manifest.installCommand!], {
        cwd: this.workspaceCwd,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let output = '';
      const handleChunk = (buf: Buffer) => {
        const text = buf.toString('utf-8');
        output += text;
        onLog?.(text);
      };

      child.stdout.on('data', handleChunk);
      child.stderr.on('data', handleChunk);

      child.on('error', (err) => {
        resolve({ ok: false, exitCode: 1, output: `${output}\n${err.message}` });
      });

      child.on('close', (code) => {
        resolve({ ok: code === 0, exitCode: code, output });
      });
    });
  }
}

export function isToolApplicableToParent(
  manifest: ToolManifest,
  parentNode: WorkflowNode,
  parentContext: Record<string, string>,
  parentCapabilities?: Set<string>
): boolean {
  const rules = manifest.applicableParents;
  if (!rules || rules.length === 0) {
    return true;
  }

  for (const rule of rules) {
    if (rule === '*') {
      return true;
    }
    if (rule === 'root' && parentNode.kind === 'root') {
      return true;
    }
    if (rule.startsWith('tool:') && parentNode.kind === 'tool') {
      if (parentNode.toolId === rule.slice('tool:'.length)) {
        return true;
      }
    }
    if (rule.startsWith('capability:')) {
      const cap = rule.slice('capability:'.length);
      if (Boolean(parentContext[cap]) || Boolean(parentCapabilities?.has(cap))) {
        return true;
      }
    }
  }

  return false;
}
