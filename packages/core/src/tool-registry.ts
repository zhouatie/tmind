import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { ensureDir, getGlobalToolsDir, getLocalToolsDir } from './paths.js';
import { parseOutputJson, renderTemplate } from './template.js';
import type {
  InstalledTool,
  ToolConfigData,
  ToolConfigTab,
  ToolConfigureConfig,
  ToolManifest,
  ToolParamField,
  ToolParamOption,
  ToolSupervisorInvocationPolicy,
  WorkflowNode,
} from './types.js';

function normalizeConfigTabs(raw: unknown): ToolConfigTab[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const seen = new Set<string>();
  const tabs: ToolConfigTab[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    const label = typeof obj.label === 'string' ? obj.label.trim() : '';
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    const badge =
      typeof obj.badge === 'string' && obj.badge.trim() ? obj.badge.trim() : undefined;
    tabs.push({
      id,
      label,
      ...(badge ? { badge } : {}),
    });
  }
  return tabs.length > 0 ? tabs : undefined;
}

const execAsync = promisify(exec);

const VALID_ID = /^[a-z0-9][a-z0-9-_]*$/i;

export function resolveToolSupervisorInvocation(
  manifest: Pick<
    ToolManifest,
    'mode' | 'allowSupervisorContinue' | 'supervisorInvocation' | 'supervisorHandoff'
  >
): ToolSupervisorInvocationPolicy {
  if (manifest.mode === 'config' || manifest.mode === 'supervisor') {
    return 'disabled';
  }
  if (manifest.supervisorInvocation) {
    return manifest.supervisorInvocation;
  }
  if (manifest.supervisorHandoff) {
    return 'disabled';
  }
  if (manifest.mode === 'daemon') {
    return 'disabled';
  }
  if (manifest.allowSupervisorContinue === false) {
    return 'confirm';
  }
  return 'auto';
}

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
  if (
    obj.mode !== 'oneshot' &&
    obj.mode !== 'daemon' &&
    obj.mode !== 'config' &&
    obj.mode !== 'supervisor'
  ) {
    throw new Error(
      `Tool "${obj.id}" requires "mode" to be "oneshot", "daemon", "config", or "supervisor"`
    );
  }
  const isConfigOnly = obj.mode === 'config';
  const isSupervisor = obj.mode === 'supervisor';
  if (!isConfigOnly && (typeof obj.command !== 'string' || !obj.command.trim())) {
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

  let supervisorHandoff: ToolManifest['supervisorHandoff'];
  if (obj.supervisorHandoff !== undefined) {
    if (
      !obj.supervisorHandoff ||
      typeof obj.supervisorHandoff !== 'object' ||
      Array.isArray(obj.supervisorHandoff)
    ) {
      throw new Error(`Tool "${obj.id}" "supervisorHandoff" must be an object`);
    }
    const rawHandoff = obj.supervisorHandoff as Record<string, unknown>;
    const exitCodes = Array.isArray(rawHandoff.exitCodes)
      ? rawHandoff.exitCodes.filter(
          (x): x is number => typeof x === 'number' && Number.isInteger(x) && x > 0
        )
      : [];
    if (exitCodes.length === 0) {
      throw new Error(
        `Tool "${obj.id}" "supervisorHandoff" requires a non-empty positive integer "exitCodes" array`
      );
    }
    supervisorHandoff = {
      exitCodes,
      ...(typeof rawHandoff.instruction === 'string' && rawHandoff.instruction.trim()
        ? { instruction: rawHandoff.instruction }
        : {}),
      ...(typeof rawHandoff.autoStart === 'boolean' ? { autoStart: rawHandoff.autoStart } : {}),
    };
  }

  let configure: ToolConfigureConfig | undefined;
  if (obj.configure !== undefined) {
    if (!obj.configure || typeof obj.configure !== 'object' || Array.isArray(obj.configure)) {
      throw new Error(`Tool "${obj.id}" "configure" must be an object`);
    }
    const rawCfg = obj.configure as Record<string, unknown>;
    if (typeof rawCfg.saveCommand !== 'string' || !rawCfg.saveCommand.trim()) {
      throw new Error(`Tool "${obj.id}" "configure" requires a non-empty "saveCommand"`);
    }
    const readCommand =
      typeof rawCfg.readCommand === 'string' && rawCfg.readCommand.trim()
        ? rawCfg.readCommand
        : undefined;
    const params = Array.isArray(rawCfg.params) ? (rawCfg.params as ToolParamField[]) : [];
    if (params.length === 0 && !readCommand) {
      throw new Error(
        `Tool "${obj.id}" "configure" requires a non-empty "params" array or a "readCommand"`
      );
    }
    const saveInput =
      rawCfg.saveInput === 'json-stdin'
        ? 'json-stdin'
        : rawCfg.saveInput === 'template'
          ? 'template'
          : undefined;
    const tabs = normalizeConfigTabs(rawCfg.tabs);
    const order =
      typeof rawCfg.order === 'number' && Number.isFinite(rawCfg.order)
        ? rawCfg.order
        : undefined;
    configure = {
      title:
        typeof rawCfg.title === 'string' && rawCfg.title.trim()
          ? rawCfg.title.trim()
          : undefined,
      ...(order !== undefined ? { order } : {}),
      ...(tabs ? { tabs } : {}),
      params,
      readCommand,
      saveCommand: rawCfg.saveCommand,
      ...(saveInput ? { saveInput } : {}),
    };
  }
  if (isConfigOnly && !configure) {
    throw new Error(`Tool "${obj.id}" with mode "config" requires a "configure" section`);
  }

  let timeouts: ToolManifest['timeouts'];
  if (obj.timeouts && typeof obj.timeouts === 'object' && !Array.isArray(obj.timeouts)) {
    const rawTimeouts = obj.timeouts as Record<string, unknown>;
    const idleMs =
      typeof rawTimeouts.idleMs === 'number' && Number.isFinite(rawTimeouts.idleMs) && rawTimeouts.idleMs > 0
        ? Math.floor(rawTimeouts.idleMs)
        : undefined;
    const maxDurationMs =
      typeof rawTimeouts.maxDurationMs === 'number' &&
      Number.isFinite(rawTimeouts.maxDurationMs) &&
      rawTimeouts.maxDurationMs > 0
        ? Math.floor(rawTimeouts.maxDurationMs)
        : undefined;
    if (idleMs !== undefined || maxDurationMs !== undefined) {
      timeouts = {
        ...(idleMs !== undefined ? { idleMs } : {}),
        ...(maxDurationMs !== undefined ? { maxDurationMs } : {}),
      };
    }
  }

  const capabilities = Array.isArray(obj.capabilities)
    ? obj.capabilities
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .map((x) => x.trim())
    : undefined;

  const allowSupervisorContinue =
    typeof obj.allowSupervisorContinue === 'boolean' ? obj.allowSupervisorContinue : undefined;

  const rawSupervisorInvocation =
    typeof obj.supervisorInvocation === 'string' ? obj.supervisorInvocation.trim() : '';
  let supervisorInvocation: ToolSupervisorInvocationPolicy | undefined;
  if (rawSupervisorInvocation) {
    if (
      rawSupervisorInvocation === 'auto' ||
      rawSupervisorInvocation === 'confirm' ||
      rawSupervisorInvocation === 'disabled'
    ) {
      supervisorInvocation = rawSupervisorInvocation;
    } else {
      throw new Error(
        `Tool "${obj.id}" "supervisorInvocation" must be "auto", "confirm", or "disabled"`
      );
    }
  }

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
    applicableParents:
      isConfigOnly || isSupervisor
        ? []
        : Array.isArray(obj.applicableParents)
          ? obj.applicableParents.filter((x): x is string => typeof x === 'string')
          : ['*'],
    provides:
      obj.provides && typeof obj.provides === 'object' && !Array.isArray(obj.provides)
        ? Object.fromEntries(
            Object.entries(obj.provides as Record<string, unknown>).map(([k, v]) => [k, String(v)])
          )
        : undefined,
    consumes: Array.isArray(obj.consumes)
      ? obj.consumes
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x) => x.trim())
      : undefined,
    configMeta:
      obj.configMeta && typeof obj.configMeta === 'object' && !Array.isArray(obj.configMeta)
        ? (obj.configMeta as Record<string, unknown>)
        : undefined,
    externalUrl:
      typeof obj.externalUrl === 'string' && obj.externalUrl.trim()
        ? obj.externalUrl.trim()
        : undefined,
    externalLinks:
      typeof obj.externalLinks === 'string' && obj.externalLinks.trim()
        ? obj.externalLinks.trim()
        : undefined,
    treeViewFile:
      typeof obj.treeViewFile === 'string' && obj.treeViewFile.trim()
        ? obj.treeViewFile.trim()
        : undefined,
    treeViewSelectable: obj.treeViewSelectable === true ? true : undefined,
    treeViewEditable: obj.treeViewEditable === true ? true : undefined,
    treeViewSyncCommand:
      typeof obj.treeViewSyncCommand === 'string' && obj.treeViewSyncCommand.trim()
        ? obj.treeViewSyncCommand.trim()
        : undefined,
    treeViewSyncLabel:
      typeof obj.treeViewSyncLabel === 'string' && obj.treeViewSyncLabel.trim()
        ? obj.treeViewSyncLabel.trim()
        : undefined,
    titleTemplate: typeof obj.titleTemplate === 'string' ? obj.titleTemplate : undefined,
    params: Array.isArray(obj.params) ? (obj.params as ToolManifest['params']) : [],
    command: typeof obj.command === 'string' ? obj.command : '',
    awaitInputExitCodes:
      awaitInputExitCodes && awaitInputExitCodes.length > 0 ? awaitInputExitCodes : undefined,
    ...(supervisorHandoff ? { supervisorHandoff } : {}),
    followUp,
    cleanup,
    readyPattern: typeof obj.readyPattern === 'string' ? obj.readyPattern : undefined,
    readyTimeoutMs: typeof obj.readyTimeoutMs === 'number' ? obj.readyTimeoutMs : undefined,
    ...(timeouts ? { timeouts } : {}),
    ...(capabilities && capabilities.length > 0 ? { capabilities } : {}),
    ...(allowSupervisorContinue !== undefined ? { allowSupervisorContinue } : {}),
    ...(supervisorInvocation ? { supervisorInvocation } : {}),
    checkCommand: typeof obj.checkCommand === 'string' ? obj.checkCommand : undefined,
    installCommand: typeof obj.installCommand === 'string' ? obj.installCommand : undefined,
    configure,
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

  private async withInstalledToolsEnv<T>(
    fn: (env: NodeJS.ProcessEnv) => Promise<T>
  ): Promise<T> {
    const tools = await this.listTools();
    const summary = tools.map((t) => ({
      id: t.manifest.id,
      name: t.manifest.name,
      category: t.manifest.category,
      icon: t.manifest.icon,
      mode: t.manifest.mode,
      scope: t.scope,
      consumes: t.manifest.consumes || [],
      configMeta: t.manifest.configMeta || undefined,
    }));
    const tmpFile = path.join(
      os.tmpdir(),
      `tmind-tools-${process.pid}-${crypto.randomUUID()}.json`
    );
    fs.writeFileSync(tmpFile, JSON.stringify(summary, null, 2), 'utf-8');
    try {
      return await fn({
        ...process.env,
        TMIND_TOOLS_FILE: tmpFile,
      });
    } finally {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore cleanup failure
      }
    }
  }

  private async runOptionsCommand(
    renderedCommand: string,
    env: NodeJS.ProcessEnv = process.env
  ): Promise<ToolParamOption[] | null> {
    const shell = process.env.SHELL || '/bin/zsh';
    try {
      const { stdout } = await execAsync(renderedCommand, {
        shell,
        cwd: this.workspaceCwd,
        timeout: 8000,
        maxBuffer: 2 * 1024 * 1024,
        env,
      });
      const parsed = parseOutputJson(stdout);
      const rawList = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { options?: unknown }).options)
          ? (parsed as { options: unknown[] }).options
          : null;
      if (!rawList) {
        return null;
      }
      const options: ToolParamOption[] = [];
      const seen = new Set<string>();
      for (const item of rawList) {
        if (typeof item === 'string') {
          if (seen.has(item)) continue;
          seen.add(item);
          options.push({ label: item, value: item });
          continue;
        }
        if (!item || typeof item !== 'object') continue;
        const obj = item as {
          label?: unknown;
          value?: unknown;
          group?: unknown;
          groupPath?: unknown;
          meta?: unknown;
          badge?: unknown;
          badgeTone?: unknown;
          disabled?: unknown;
        };
        if (typeof obj.value !== 'string') continue;
        if (seen.has(obj.value)) continue;
        seen.add(obj.value);
        const label =
          typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : obj.value;
        const validTones = new Set(['neutral', 'accent', 'success', 'warning', 'danger']);
        const option: ToolParamOption = { label, value: obj.value };
        if (typeof obj.group === 'string' && obj.group.trim()) option.group = obj.group.trim();
        if (Array.isArray(obj.groupPath)) {
          const gp = obj.groupPath
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim());
          if (gp.length > 0) option.groupPath = gp;
        }
        if (typeof obj.meta === 'string' && obj.meta.trim()) option.meta = obj.meta.trim();
        if (typeof obj.badge === 'string' && obj.badge.trim()) option.badge = obj.badge.trim();
        if (typeof obj.badgeTone === 'string' && validTones.has(obj.badgeTone)) {
          option.badgeTone = obj.badgeTone as ToolParamOption['badgeTone'];
        }
        if (obj.disabled === true) option.disabled = true;
        options.push(option);
      }
      return options.length > 0 ? options : null;
    } catch {
      return null;
    }
  }

  async resolveParamOptions(
    manifest: ToolManifest,
    options: {
      scope?: 'params' | 'configure';
      context?: Record<string, string>;
      fieldsOverride?: ToolParamField[];
      env?: NodeJS.ProcessEnv;
    } = {}
  ): Promise<Record<string, ToolParamOption[]>> {
    const scope = options.scope || 'params';
    const fields =
      options.fieldsOverride ||
      (scope === 'configure' ? manifest.configure?.params || [] : manifest.params || []);
    const context = options.context || {};
    const env = options.env || process.env;

    const commandByFieldKey = new Map<string, string>();
    const uniqueCommands = new Set<string>();

    for (const field of fields) {
      if (!field.optionsCommand?.trim()) continue;
      const rendered = renderTemplate(field.optionsCommand, {
        params: {},
        context,
        parent: { output: '', outputFile: '' },
        node: { id: manifest.id, title: manifest.name },
      }).trim();
      if (!rendered) continue;
      commandByFieldKey.set(field.key, rendered);
      uniqueCommands.add(rendered);
    }

    if (uniqueCommands.size === 0) {
      return {};
    }

    const resultsByCommand = new Map<string, ToolParamOption[] | null>();
    await Promise.all(
      Array.from(uniqueCommands).map(async (cmd) => {
        const list = await this.runOptionsCommand(cmd, env);
        resultsByCommand.set(cmd, list);
      })
    );

    const optionsByKey: Record<string, ToolParamOption[]> = {};
    for (const field of fields) {
      const cmd = commandByFieldKey.get(field.key);
      if (!cmd) continue;
      const dynamicOpts = resultsByCommand.get(cmd);
      if (dynamicOpts && dynamicOpts.length > 0) {
        optionsByKey[field.key] = dynamicOpts;
      } else if (field.options && field.options.length > 0) {
        optionsByKey[field.key] = field.options;
      }
    }

    return optionsByKey;
  }

  async readToolConfig(manifest: ToolManifest): Promise<ToolConfigData> {
    const configure = manifest.configure;
    if (!configure) {
      throw new Error(`Tool "${manifest.id}" does not declare a configure section.`);
    }

    return this.withInstalledToolsEnv(async (env) => {
      const readRaw = async (): Promise<{
        values: Record<string, unknown>;
        dynamicParams?: ToolParamField[];
        dynamicTabs?: ToolConfigTab[];
        dynamicOptionsByKey?: Record<string, ToolParamOption[]>;
      }> => {
        if (!configure.readCommand?.trim()) {
          return { values: {} };
        }
        const shell = process.env.SHELL || '/bin/zsh';
        try {
          const { stdout } = await execAsync(configure.readCommand, {
            shell,
            cwd: this.workspaceCwd,
            timeout: 8000,
            maxBuffer: 2 * 1024 * 1024,
            env,
          });
          const parsed = parseOutputJson(stdout);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const obj = parsed as Record<string, unknown>;
            const isDynamicSchema =
              obj.__tmindConfigSchema === true ||
              (Array.isArray(obj.params) &&
                Boolean(obj.values) &&
                typeof obj.values === 'object' &&
                !Array.isArray(obj.values));
            if (isDynamicSchema) {
              const dynamicParams = Array.isArray(obj.params)
                ? (obj.params as ToolParamField[])
                : undefined;
              const dynamicTabs = normalizeConfigTabs(obj.tabs);
              const dynamicValues =
                obj.values && typeof obj.values === 'object' && !Array.isArray(obj.values)
                  ? (obj.values as Record<string, unknown>)
                  : {};
              const dynamicOptionsByKey =
                obj.optionsByKey &&
                typeof obj.optionsByKey === 'object' &&
                !Array.isArray(obj.optionsByKey)
                  ? (obj.optionsByKey as Record<string, ToolParamOption[]>)
                  : undefined;
              return {
                values: dynamicValues,
                dynamicParams,
                dynamicTabs,
                dynamicOptionsByKey,
              };
            }
            return { values: obj };
          }
          return { values: {} };
        } catch {
          return { values: {} };
        }
      };

      const readResult = await readRaw();
      const effectiveParams =
        readResult.dynamicParams && readResult.dynamicParams.length > 0
          ? readResult.dynamicParams
          : configure.params || [];
      const effectiveTabs = readResult.dynamicTabs ?? configure.tabs;

      const resolvedOptions = await this.resolveParamOptions(manifest, {
        scope: 'configure',
        fieldsOverride: effectiveParams,
        env,
      });

      const optionsByKey: Record<string, ToolParamOption[]> = {
        ...resolvedOptions,
        ...(readResult.dynamicOptionsByKey || {}),
      };

      return {
        values: readResult.values,
        optionsByKey,
        ...(readResult.dynamicParams ? { params: readResult.dynamicParams } : {}),
        ...(effectiveTabs ? { tabs: effectiveTabs } : {}),
      };
    });
  }

  saveToolConfig(
    manifest: ToolManifest,
    params: Record<string, unknown>
  ): Promise<{ ok: boolean; exitCode: number | null; output: string }> {
    const configure = manifest.configure;
    if (!configure) {
      return Promise.resolve({
        ok: false,
        exitCode: 1,
        output: `Tool "${manifest.id}" does not declare a configure section.`,
      });
    }

    const useJsonStdin = configure.saveInput === 'json-stdin';
    const rendered = useJsonStdin
      ? configure.saveCommand
      : renderTemplate(configure.saveCommand, {
          params,
          context: {},
          parent: { output: '', outputFile: '' },
          node: { id: manifest.id, title: manifest.name },
        });

    const shell = process.env.SHELL || '/bin/zsh';
    return this.withInstalledToolsEnv(
      (env) =>
        new Promise((resolve) => {
          const child = spawn(shell, ['-c', rendered], {
            cwd: this.workspaceCwd,
            env,
            stdio: [useJsonStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
          });

          if (useJsonStdin && child.stdin) {
            child.stdin.on('error', () => {
              // ignore EPIPE if command exits early
            });
            child.stdin.write(JSON.stringify(params));
            child.stdin.end();
          }

          let output = '';
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
              child.kill('SIGTERM');
            } catch {
              // ignore
            }
            resolve({
              ok: false,
              exitCode: 124,
              output: `${output}\nConfiguration save command timed out.`.trim(),
            });
          }, 15_000);
          timer.unref?.();

          const handleChunk = (buf: Buffer) => {
            output += buf.toString('utf-8');
          };

          child.stdout?.on('data', handleChunk);
          child.stderr?.on('data', handleChunk);

          child.on('error', (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ ok: false, exitCode: 1, output: `${output}\n${err.message}`.trim() });
          });

          child.on('close', (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ ok: code === 0, exitCode: code, output: output.trim() });
          });
        })
    );
  }

  runTreeViewSync(
    manifest: ToolManifest,
    scope: {
      params: Record<string, unknown>;
      context: Record<string, string>;
      inputs?: Record<string, unknown>;
      node?: { id: string; title: string };
      cwd?: string;
      timeoutMs?: number;
    }
  ): Promise<{ ok: boolean; exitCode: number | null; output: string }> {
    const syncCmd = manifest.treeViewSyncCommand?.trim();
    if (!syncCmd) {
      return Promise.resolve({
        ok: false,
        exitCode: 1,
        output: `Tool "${manifest.id}" does not declare a treeViewSyncCommand.`,
      });
    }

    const rendered = renderTemplate(syncCmd, {
      params: scope.params || {},
      context: scope.context || {},
      inputs: scope.inputs || {},
      parent: { output: '', outputFile: '' },
      node: scope.node || { id: manifest.id, title: manifest.name },
    });

    const cwd =
      scope.cwd && fs.existsSync(scope.cwd) && fs.statSync(scope.cwd).isDirectory()
        ? scope.cwd
        : this.workspaceCwd;
    const timeoutMs = scope.timeoutMs ?? 60_000;
    const shell = process.env.SHELL || '/bin/zsh';

    return new Promise((resolve) => {
      const child = spawn(shell, ['-c', rendered], {
        cwd,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let output = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        resolve({
          ok: false,
          exitCode: 124,
          output: `${output}\nTree view sync command timed out.`.trim(),
        });
      }, timeoutMs);
      timer.unref?.();

      const handleChunk = (buf: Buffer) => {
        output += buf.toString('utf-8');
      };

      child.stdout.on('data', handleChunk);
      child.stderr.on('data', handleChunk);

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, exitCode: 1, output: `${output}\n${err.message}`.trim() });
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: code === 0, exitCode: code, output: output.trim() });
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
  if (manifest.mode === 'config' || manifest.mode === 'supervisor') {
    return false;
  }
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
