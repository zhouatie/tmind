#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { Command } from 'commander';
import {
  DEFAULT_SERVER_PORT,
  ExecutionEngine,
  RunStore,
  TemplateStore,
  ToolRegistry,
  WorkflowStore,
  isToolRunnableStandalone,
  planStandaloneToolRun,
  resolveSelectionExecutionScope,
  resolveToolReference,
  resolveToolSupervisorInvocation,
  resolveWorkflowReference,
  type InstalledTool,
  type NodeLogEvent,
  type NodeRuntimeState,
  type ToolParamOption,
  type ToolRun,
  type ToolRunSummary,
  type WorkflowCwdMode,
  type WorkflowDocument,
  type WorkflowRunPlan,
} from '@tmind/core';
import { startServer } from '@tmind/server';
import {
  buildStandaloneToolRunResult,
  buildSupervisorReportPayload,
  buildWebRunUrl,
  buildWebToolRunUrl,
  ctlFetchJson,
  detectExternalClientMetadata,
  ensureServerReady,
  formatStandaloneToolResultMarkdown,
  formatWaitResultMarkdown,
  resolveControlServerUrl,
  tailTextLines,
  waitForStandaloneToolRun,
  waitForSupervisorEvent,
} from './ctl-helpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveWebDistDir(): string | undefined {
  const candidates = [
    path.resolve(__dirname, '../../web/dist'),
    path.resolve(__dirname, '../web-dist'),
  ];
  return candidates.find((p) => fs.existsSync(path.join(p, 'index.html')));
}

function resolveBuiltinSkillsDir(): string | undefined {
  const candidates = [
    path.resolve(__dirname, '../../../skills'),
    path.resolve(__dirname, '../skills'),
  ];
  return candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isDirectory());
}

function openBrowser(url: string): void {
  if (process.platform === 'darwin') {
    execFile('open', [url], () => {});
  } else if (process.platform === 'win32') {
    execFile('cmd', ['/c', 'start', '', url], () => {});
  } else {
    execFile('xdg-open', [url], () => {});
  }
}

function parseInputArgs(entries: string[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const item of entries) {
    const eqIndex = item.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = item.slice(0, eqIndex).trim();
    const val = item.slice(eqIndex + 1);
    if (key) {
      result[key] = val;
    }
  }
  return result;
}

function parseToolParamsInput(
  rawJson?: string,
  entries: string[] = []
): Record<string, unknown> {
  let result: Record<string, unknown> = {};
  if (rawJson?.trim()) {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('--params must be a JSON object');
    }
    result = { ...(parsed as Record<string, unknown>) };
  }
  const kv = parseInputArgs(entries);
  return { ...result, ...kv };
}

function parseToolContextJson(rawJson?: string): Record<string, string> {
  if (!rawJson?.trim()) return {};
  const parsed = JSON.parse(rawJson);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--context must be a JSON object');
  }
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    const s = typeof v === 'string' ? v.trim() : String(v).trim();
    if (s) result[k] = s;
  }
  return result;
}

function parseSetOverrides(entries: string[]): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  for (const item of entries) {
    const eqIndex = item.indexOf('=');
    if (eqIndex <= 0) continue;
    const lhs = item.slice(0, eqIndex).trim();
    const rhs = item.slice(eqIndex + 1);
    const dotIndex = lhs.indexOf('.');
    if (dotIndex <= 0) continue;
    const nodeId = lhs.slice(0, dotIndex).trim();
    const paramKey = lhs.slice(dotIndex + 1).trim();
    if (!result[nodeId]) result[nodeId] = {};
    result[nodeId][paramKey] = rhs;
  }
  return result;
}

const program = new Command();

program
  .name('tmind')
  .description('Mindmap-driven local CLI workflow orchestrator')
  .version('0.1.0')
  .option('-p, --port <port>', 'Web server port', String(DEFAULT_SERVER_PORT))
  .option('--host <host>', 'Web server host', '127.0.0.1')
  .option('--no-open', 'Do not open browser automatically')
  .action(async (opts: { port: string; host: string; open: boolean }) => {
    const port = Number.parseInt(opts.port, 10) || DEFAULT_SERVER_PORT;
    const webDistDir = resolveWebDistDir();
    let running;
    try {
      running = await startServer({
        port,
        host: opts.host,
        webDistDir,
        workspaceCwd: process.cwd(),
      });
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }

    const bindHint =
      opts.host === '0.0.0.0' || opts.host === '::'
        ? ` (listening on ${opts.host}:${running.port})`
        : '';
    console.log(`tmind running at ${running.url}${bindHint}`);
    if (opts.open) {
      openBrowser(running.url);
    }

    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) {
        process.exit(1);
      }
      shuttingDown = true;
      const forceTimer = setTimeout(() => {
        process.exit(1);
      }, 3000);
      forceTimer.unref?.();
      try {
        await running.close();
      } finally {
        clearTimeout(forceTimer);
      }
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
  });

program
  .command('run <workflow>')
  .description('Execute a saved workflow headlessly in the terminal')
  .option('--from <nodeId>', 'Start execution from a specific node ID')
  .option(
    '--target <nodeId>',
    'Run only the path/branch for specific target node ID(s) (repeatable)',
    (v, prev: string[]) => [...prev, v],
    [] as string[]
  )
  .option('--name <runName>', 'Optional label for this run round')
  .option(
    '--input <key=value>',
    'Provide a workflow input value (repeatable)',
    (v, prev: string[]) => [...prev, v],
    [] as string[]
  )
  .option(
    '--set <node.param=value>',
    'Override a node parameter',
    (v, prev: string[]) => [...prev, v],
    [] as string[]
  )
  .option('--keep-alive', 'Keep daemon processes alive until Ctrl+C', false)
  .option('--cleanup-on-abort', 'Clean up created node resources when aborted via Ctrl+C', false)
  .action(
    async (
      workflowRef: string,
      opts: {
        from?: string;
        target: string[];
        name?: string;
        input: string[];
        set: string[];
        keepAlive: boolean;
        cleanupOnAbort: boolean;
      }
    ) => {
      const store = new WorkflowStore();
      const doc = store.load(workflowRef);
      if (!doc) {
        console.error(`Workflow not found: ${workflowRef}`);
        process.exit(1);
      }

      const registry = new ToolRegistry(process.cwd());
      const runStore = new RunStore();
      const engine = new ExecutionEngine(registry);
      const installedTools = await registry.listTools();
      const toolNameById = new Map(
        installedTools.map((t) => [t.manifest.id, t.manifest.name])
      );
      const nodeById = new Map(doc.nodes.map((n) => [n.id, n]));
      const formatNodeLabel = (nodeId: string, resolvedTitle?: string): string => {
        const node = nodeById.get(nodeId);
        const toolName = node?.toolId ? toolNameById.get(node.toolId)?.trim() : undefined;
        const summary = (resolvedTitle || node?.title || '').trim();
        if (toolName) {
          if (!summary || summary.toLowerCase() === toolName.toLowerCase()) {
            return toolName;
          }
          return `${toolName} · ${summary}`;
        }
        return summary || nodeId;
      };

      const inputs = parseInputArgs(opts.input);
      const overrides = parseSetOverrides(opts.set);
      const targetScope =
        opts.target.length > 0 ? resolveSelectionExecutionScope(doc, opts.target) : undefined;
      if (opts.target.length > 0 && (!targetScope || targetScope.includedNodeIds.length === 0)) {
        console.error(`No valid target nodes found: ${opts.target.join(', ')}`);
        process.exit(1);
      }
      const run = runStore.create(doc, {
        name: opts.name,
        inputs,
        paramOverridesByNode: overrides,
        ...(targetScope ? { includedNodeIds: targetScope.includedNodeIds } : {}),
      });

      let cleaningUp = false;
      const cleanup = async () => {
        if (cleaningUp) {
          process.exit(130);
        }
        cleaningUp = true;
        const forceTimer = setTimeout(() => {
          process.exit(130);
        }, opts.cleanupOnAbort ? 15_000 : 3000);
        forceTimer.unref?.();
        try {
          await engine.stopAll();
          if (opts.cleanupOnAbort) {
            const cleanRes = await engine.cleanupRun(doc, run.id, {
              inputs: run.inputs,
              paramOverridesByNode: overrides,
              force: false,
            });
            run.states = { ...run.states, ...cleanRes.states };
            run.status = 'stopped';
            run.endedAt = new Date().toISOString();
            runStore.save(run);
            if (cleanRes.needsForce) {
              for (const b of cleanRes.blockedNodes) {
                console.error(
                  `[cleanup] skipped ${b.resourceLabel || b.nodeTitle}: ${b.reason} (re-run cleanup with force if intended)`
                );
              }
            }
          }
        } finally {
          clearTimeout(forceTimer);
        }
        process.exit(130);
      };
      process.on('SIGINT', () => void cleanup());
      process.on('SIGTERM', () => void cleanup());

      const startedNodes = new Set<string>();
      const latestTitleByNodeId = new Map<string, string>();
      engine.on('node:state', (state: NodeRuntimeState) => {
        if (state.resolvedTitle) {
          latestTitleByNodeId.set(state.nodeId, state.resolvedTitle);
        }
        const title = formatNodeLabel(state.nodeId, state.resolvedTitle);
        if (state.status === 'running' && !startedNodes.has(state.nodeId)) {
          startedNodes.add(state.nodeId);
          console.log(`[${title}] start: ${state.command || ''}`);
        } else if (state.status === 'ready') {
          console.log(`[${title}] ready (pid=${state.pid})`);
        } else if (state.status === 'waiting') {
          const suffix = state.externalUrl ? ` (${state.externalUrl})` : '';
          console.log(`[${title}] waiting${suffix}`);
        } else if (state.status === 'success') {
          console.log(`[${title}] success`);
        } else if (state.status === 'failed') {
          console.error(`[${title}] failed (exit=${state.exitCode ?? 1})${state.error ? ` ${state.error}` : ''}`);
        }
      });

      engine.on('node:log', (log: NodeLogEvent) => {
        const title = formatNodeLabel(log.nodeId, latestTitleByNodeId.get(log.nodeId));
        const lines = log.chunk.replace(/\r\n/g, '\n').split('\n');
        for (const line of lines) {
          if (!line) continue;
          const out = log.stream === 'stderr' ? process.stderr : process.stdout;
          out.write(`[${title}] ${line}\n`);
        }
      });

      const result = await engine.runWorkflow(doc, {
        runId: run.id,
        inputs: run.inputs,
        fromNodeId: opts.from,
        ...(run.includedNodeIds ? { includedNodeIds: run.includedNodeIds } : {}),
        paramOverridesByNode: overrides,
        keepDaemons: opts.keepAlive,
      });

      run.states = result.states;
      run.status = result.status;
      if (result.status !== 'waiting' && result.status !== 'running' && result.status !== 'ready') {
        run.endedAt = new Date().toISOString();
      }
      runStore.save(run);

      if (result.paused) {
        console.log(`Run ${run.id} (${run.name}) is waiting. Resume it in tmind UI.`);
        process.exit(0);
      }

      if (opts.keepAlive) {
        console.log('Workflow finished. Daemons remain active (Ctrl+C to stop).');
        return;
      }

      process.exit(result.ok ? 0 : 1);
    }
  );

program
  .command('workflows')
  .description('List saved workflows')
  .action(() => {
    const store = new WorkflowStore();
    const list = store.list();
    if (list.length === 0) {
      console.log('No workflows saved.');
      return;
    }
    for (const wf of list) {
      console.log(`${wf.id}\t${wf.name}\t(${wf.nodes.length} nodes)`);
    }
  });

const workflowCmd = program.command('workflow').description('Manage saved workflows');

workflowCmd
  .command('list')
  .description('List saved workflows')
  .action(() => {
    const store = new WorkflowStore();
    const list = store.list();
    if (list.length === 0) {
      console.log('No workflows saved.');
      return;
    }
    for (const wf of list) {
      console.log(`${wf.id}\t${wf.name}\t(${wf.nodes.length} nodes)`);
    }
  });

workflowCmd
  .command('rename <workflow> <newName>')
  .alias('mv')
  .description('Rename a saved workflow by ID or name')
  .action((workflowRef: string, newName: string) => {
    const trimmed = newName.trim();
    if (!trimmed) {
      console.error('Workflow name is required');
      process.exit(1);
    }
    const store = new WorkflowStore();
    const all = store.list();
    let target = all.find((wf) => wf.id === workflowRef);
    if (!target) {
      const byName = all.filter((wf) => wf.name === workflowRef);
      if (byName.length > 1) {
        console.error(
          `Multiple workflows named "${workflowRef}". Specify an ID instead:\n${byName
            .map((wf) => `  ${wf.id}\t${wf.name}`)
            .join('\n')}`
        );
        process.exit(1);
      }
      target = byName[0];
    }
    if (!target) {
      console.error(`Workflow not found: ${workflowRef}`);
      process.exit(1);
    }
    const updated = store.rename(target.id, trimmed);
    if (!updated) {
      console.error(`Workflow not found: ${workflowRef}`);
      process.exit(1);
    }
    console.log(`renamed ${updated.id} (${target.name} -> ${updated.name})`);
  });

workflowCmd
  .command('remove <workflow>')
  .alias('rm')
  .description('Delete a saved workflow by ID or name')
  .action((workflowRef: string) => {
    const store = new WorkflowStore();
    const all = store.list();
    const byId = all.find((wf) => wf.id === workflowRef);
    let target = byId;
    if (!target) {
      const byName = all.filter((wf) => wf.name === workflowRef);
      if (byName.length > 1) {
        console.error(
          `Multiple workflows named "${workflowRef}". Specify an ID instead:\n${byName
            .map((wf) => `  ${wf.id}\t${wf.name}`)
            .join('\n')}`
        );
        process.exit(1);
      }
      target = byName[0];
    }
    if (!target || !store.delete(target.id)) {
      console.error(`Workflow not found: ${workflowRef}`);
      process.exit(1);
    }
    console.log(`removed ${target.id} (${target.name})`);
  });

program
  .command('templates')
  .description('List saved workflow templates')
  .action(() => {
    const store = new TemplateStore();
    const list = store.list();
    if (list.length === 0) {
      console.log('No templates saved.');
      return;
    }
    for (const tpl of list) {
      console.log(`${tpl.id}\t${tpl.name}\t(${tpl.nodes.length} nodes)`);
    }
  });

const toolCmd = program.command('tool').description('Manage external CLI tool plugins');

toolCmd
  .command('install <path>')
  .description('Install a tool manifest file or directory of manifests')
  .action(async (targetPath: string) => {
    const registry = new ToolRegistry(process.cwd());
    try {
      const installed = await registry.installFromPath(targetPath);
      for (const item of installed) {
        console.log(`installed ${item.manifest.id} (${item.manifest.category} / ${item.manifest.name})`);
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

toolCmd
  .command('list')
  .description('List installed CLI tool plugins')
  .option('--check', 'Verify whether underlying CLIs are installed', false)
  .action(async (opts: { check: boolean }) => {
    const registry = new ToolRegistry(process.cwd());
    const list = await registry.listTools({ checkAvailability: opts.check });
    if (list.length === 0) {
      console.log('No tools installed. Run: tmind tool install <manifest-path-or-dir>');
      return;
    }
    for (const item of list) {
      const status =
        opts.check ? (item.available ? 'ready' : 'missing') : item.manifest.mode;
      console.log(
        `${item.manifest.id}\t${item.manifest.category}\t${item.manifest.name}\t[${status}]`
      );
    }
  });

toolCmd
  .command('remove <id>')
  .description('Remove an installed CLI tool plugin')
  .action((id: string) => {
    const registry = new ToolRegistry(process.cwd());
    const removed = registry.removeTool(id);
    if (!removed) {
      console.error(`Tool not found: ${id}`);
      process.exit(1);
    }
    console.log(`removed ${id}`);
  });

toolCmd
  .command('install-cli <id>')
  .description('Run the underlying CLI installCommand declared by an installed tool')
  .action(async (id: string) => {
    const registry = new ToolRegistry(process.cwd());
    const tool = await registry.getTool(id);
    if (!tool) {
      console.error(`Tool not found: ${id}`);
      process.exit(1);
    }
    const res = await registry.installToolCli(tool.manifest, (chunk) => {
      process.stdout.write(chunk);
    });
    process.exit(res.ok ? 0 : 1);
  });

async function ctlRequest(
  serverUrl: string,
  reqPath: string,
  init?: RequestInit
): Promise<unknown> {
  return ctlFetchJson(serverUrl, reqPath, init);
}

async function resolveRemoteWorkflow(
  serverUrl: string,
  workflowRef: string
): Promise<WorkflowDocument> {
  const res = (await ctlRequest(serverUrl, '/api/workflows')) as {
    workflows?: WorkflowDocument[];
  };
  const workflows = Array.isArray(res.workflows) ? res.workflows : [];
  const matched = resolveWorkflowReference(workflows, workflowRef);
  if (matched.workflow) {
    return matched.workflow;
  }
  if (matched.ambiguous && matched.ambiguous.length > 0) {
    const list = matched.ambiguous.map((w) => `  ${w.id}\t${w.name}`).join('\n');
    throw new Error(`工作流名称不唯一 "${workflowRef}"，请指定精确名称或 ID：\n${list}`);
  }
  const available = workflows.map((w) => `  ${w.id}\t${w.name}`).join('\n');
  throw new Error(
    workflows.length > 0
      ? `未找到工作流 "${workflowRef}"。可用工作流：\n${available}`
      : `未找到工作流 "${workflowRef}"（当前暂无已保存工作流）`
  );
}

async function resolveRemoteTool(
  serverUrl: string,
  toolRef: string,
  options: { check?: boolean } = {}
): Promise<InstalledTool> {
  const qs = options.check ? '?check=1' : '';
  const res = (await ctlRequest(serverUrl, `/api/tools${qs}`)) as {
    tools?: InstalledTool[];
  };
  const tools = Array.isArray(res.tools) ? res.tools : [];
  const matched = resolveToolReference(tools, toolRef);
  if (matched.tool) {
    return matched.tool;
  }
  if (matched.ambiguous && matched.ambiguous.length > 0) {
    const list = matched.ambiguous
      .map((t) => `  ${t.id}\t${t.category}\t${t.name}\t[${t.mode}]`)
      .join('\n');
    throw new Error(`CLI 插件名称不唯一 "${toolRef}"，请指定精确 ID 或名称：\n${list}`);
  }
  const available = tools
    .map((t) => `  ${t.manifest.id}\t${t.manifest.category}\t${t.manifest.name}\t[${t.manifest.mode}]`)
    .join('\n');
  throw new Error(
    tools.length > 0
      ? `未找到 CLI 插件 "${toolRef}"。已安装插件：\n${available}`
      : `未找到 CLI 插件 "${toolRef}"（当前暂无已安装插件，可运行 tmind tool install <path> 安装）`
  );
}

async function resolveChainedToolContext(
  serverUrl: string,
  options: {
    fromRuns?: string[];
    rawContextJson?: string;
    explicitCwd?: string;
  }
): Promise<{ cwd: string; baseContext: Record<string, string> }> {
  const merged: Record<string, string> = {};
  for (const rawRunId of options.fromRuns || []) {
    const runId = rawRunId.trim();
    if (!runId) continue;
    const res = (await ctlRequest(
      serverUrl,
      `/api/tool-runs/${encodeURIComponent(runId)}`
    )) as { toolRun: ToolRun };
    const tr = res.toolRun;
    if (tr.baseContext) {
      for (const [k, v] of Object.entries(tr.baseContext)) {
        if (typeof v === 'string' && v.trim()) merged[k] = v.trim();
      }
    }
    if (tr.cwd?.trim()) {
      merged.cwd = tr.cwd.trim();
    }
    if (tr.state?.resolvedContext) {
      for (const [k, v] of Object.entries(tr.state.resolvedContext)) {
        if (typeof v === 'string' && v.trim()) merged[k] = v.trim();
      }
    }
    if (tr.state?.treeViewFile?.trim() && !merged.treeViewFile) {
      merged.treeViewFile = tr.state.treeViewFile.trim();
    }
  }

  const explicitCtx = parseToolContextJson(options.rawContextJson);
  Object.assign(merged, explicitCtx);

  const cwd = options.explicitCwd?.trim()
    ? path.resolve(options.explicitCwd.trim())
    : merged.cwd
      ? path.resolve(merged.cwd)
      : process.cwd();
  merged.cwd = cwd;

  return { cwd, baseContext: merged };
}

const ctlCmd = program
  .command('ctl')
  .description('Control plane commands for inspecting and steering live workflow runs')
  .option('--server <url>', 'Target tmind server URL (defaults to TMIND_SERVER_URL or ~/.tmind/server.json)');

ctlCmd
  .command('ensure-server')
  .description('Ensure tmind server is running (silently auto-starts in background by default)')
  .option('--no-auto-start', 'Fail instead of auto-starting tmind server in background')
  .option('--json', 'Output JSON payload', false)
  .action(async (opts: { autoStart: boolean; json: boolean }) => {
    try {
      const res = await ensureServerReady({
        explicitUrl: ctlCmd.opts<{ server?: string }>().server,
        autoStart: opts.autoStart,
        cliEntryPath: __filename,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          res.started
            ? `tmind server started at ${res.serverUrl}${res.pid ? ` (pid=${res.pid})` : ''}`
            : `tmind server ready at ${res.serverUrl}`
        );
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

ctlCmd
  .command('workflows')
  .description('List available workflows from tmind server')
  .option('--no-auto-start', 'Do not auto-start tmind server if offline')
  .option('--json', 'Output JSON payload', false)
  .action(async (opts: { autoStart: boolean; json: boolean }) => {
    try {
      const { serverUrl } = await ensureServerReady({
        explicitUrl: ctlCmd.opts<{ server?: string }>().server,
        autoStart: opts.autoStart,
        cliEntryPath: __filename,
      });
      const res = (await ctlRequest(serverUrl, '/api/workflows')) as {
        workflows?: WorkflowDocument[];
      };
      const workflows = Array.isArray(res.workflows) ? res.workflows : [];
      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              serverUrl,
              workflows: workflows.map((w) => ({
                id: w.id,
                name: w.name,
                ...(w.note ? { note: w.note } : {}),
                nodeCount: w.nodes.filter((n) => n.kind === 'tool').length,
                inputs: w.inputs || [],
              })),
            },
            null,
            2
          )
        );
        return;
      }
      if (workflows.length === 0) {
        console.log('No workflows saved.');
        return;
      }
      for (const wf of workflows) {
        const toolCount = wf.nodes.filter((n) => n.kind === 'tool').length;
        console.log(`${wf.id}\t${wf.name}\t(${toolCount} nodes)`);
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

ctlCmd
  .command('plan <workflow>')
  .description('Resolve a workflow and inspect cwd binding & required inputs before starting')
  .option('--cwd <dir>', 'Working directory to inject into the run (defaults to current directory)')
  .option('--cwd-mode <mode>', 'How to bind cwd: auto | base-only | override', 'auto')
  .option('--from <nodeId>', 'Start execution from a specific node ID')
  .option(
    '--target <nodeId>',
    'Plan only the path/branch for specific target node ID(s) (repeatable)',
    (v, prev: string[]) => [...prev, v],
    [] as string[]
  )
  .option(
    '--input <key=value>',
    'Provide a workflow input value (repeatable)',
    (v, prev: string[]) => [...prev, v],
    [] as string[]
  )
  .option(
    '--set <node.param=value>',
    'Override a node parameter (repeatable)',
    (v, prev: string[]) => [...prev, v],
    [] as string[]
  )
  .option('--no-auto-start', 'Do not auto-start tmind server if offline')
  .option('--json', 'Output JSON payload', true)
  .action(
    async (
      workflowRef: string,
      opts: {
        cwd?: string;
        cwdMode: string;
        from?: string;
        target: string[];
        input: string[];
        set: string[];
        autoStart: boolean;
        json: boolean;
      }
    ) => {
      try {
        const { serverUrl } = await ensureServerReady({
          explicitUrl: ctlCmd.opts<{ server?: string }>().server,
          autoStart: opts.autoStart,
          cliEntryPath: __filename,
        });
        const workflow = await resolveRemoteWorkflow(serverUrl, workflowRef);
        const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
        const cwdMode = (
          opts.cwdMode === 'base-only' || opts.cwdMode === 'override' ? opts.cwdMode : 'auto'
        ) as WorkflowCwdMode;
        const inputs = parseInputArgs(opts.input);
        const paramOverridesByNode = parseSetOverrides(opts.set);
        const res = (await ctlRequest(
          serverUrl,
          `/api/workflows/${encodeURIComponent(workflow.id)}/plan`,
          {
            method: 'POST',
            body: JSON.stringify({
              cwd,
              cwdMode,
              ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
              ...(Object.keys(paramOverridesByNode).length > 0 ? { paramOverridesByNode } : {}),
              ...(opts.from ? { fromNodeId: opts.from } : {}),
              ...(opts.target.length > 0 ? { targetNodeIds: opts.target } : {}),
            }),
          }
        )) as { plan: WorkflowRunPlan };
        console.log(JSON.stringify({ serverUrl, ...res.plan }, null, 2));
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
  );

ctlCmd
  .command('start <workflow>')
  .description('Start a workflow run on tmind server (visible in Web UI) with optional external supervisor attachment')
  .option('--cwd <dir>', 'Working directory to inject into the run (defaults to current directory)')
  .option('--cwd-mode <mode>', 'How to bind cwd: auto | base-only | override', 'auto')
  .option('--name <runName>', 'Optional label for this run round')
  .option('--from <nodeId>', 'Start execution from a specific node ID')
  .option(
    '--target <nodeId>',
    'Run only the path/branch for specific target node ID(s) (repeatable)',
    (v, prev: string[]) => [...prev, v],
    [] as string[]
  )
  .option(
    '--input <key=value>',
    'Provide a workflow input value (repeatable)',
    (v, prev: string[]) => [...prev, v],
    [] as string[]
  )
  .option(
    '--set <node.param=value>',
    'Override a node parameter (repeatable)',
    (v, prev: string[]) => [...prev, v],
    [] as string[]
  )
  .option('--goal <text>', 'Goal for the supervisor')
  .option('--supervisor-mode <mode>', 'Supervisor mode: external | managed | none', 'external')
  .option('--client-label <label>', 'Display label for external supervisor host (e.g. T3, pi)')
  .option('--external-url <url>', 'Optional URL of the external supervisor session')
  .option('--max-interventions <n>', 'Max intervention rounds')
  .option('--max-node-retries <n>', 'Max retries per node')
  .option('--idle-timeout <seconds>', 'Stall idle timeout in seconds')
  .option('--lease-ttl <seconds>', 'External supervisor heartbeat lease TTL in seconds')
  .option('--allow-preset-supervisors', 'Keep blueprint node-level preset supervisors enabled', false)
  .option('--system-prompt <text>', 'Explicit supervisor rules/system prompt for this run')
  .option('--auto-approve-tools', 'Allow confirm-policy tools to execute without manual confirmation', false)
  .option('--no-tool-invocation', 'Disable on-demand plugin tool invocation by supervisor')
  .option('--no-shell', 'Disable direct shell environment repair')
  .option('--force', 'Start even if required inputs/params appear missing in preflight', false)
  .option('--no-auto-start', 'Do not auto-start tmind server if offline')
  .action(
    async (
      workflowRef: string,
      opts: {
        cwd?: string;
        cwdMode: string;
        name?: string;
        from?: string;
        target: string[];
        input: string[];
        set: string[];
        goal?: string;
        systemPrompt?: string;
        supervisorMode: string;
        clientLabel?: string;
        externalUrl?: string;
        maxInterventions?: string;
        maxNodeRetries?: string;
        idleTimeout?: string;
        leaseTtl?: string;
        allowPresetSupervisors: boolean;
        autoApproveTools: boolean;
        toolInvocation: boolean;
        shell: boolean;
        force: boolean;
        autoStart: boolean;
      }
    ) => {
      try {
        const serverInfo = await ensureServerReady({
          explicitUrl: ctlCmd.opts<{ server?: string }>().server,
          autoStart: opts.autoStart,
          cliEntryPath: __filename,
        });
        const { serverUrl } = serverInfo;
        const workflow = await resolveRemoteWorkflow(serverUrl, workflowRef);
        const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
        const cwdMode = (
          opts.cwdMode === 'base-only' || opts.cwdMode === 'override' ? opts.cwdMode : 'auto'
        ) as WorkflowCwdMode;
        const inputs = parseInputArgs(opts.input);
        const paramOverridesByNode = parseSetOverrides(opts.set);

        const planRes = (await ctlRequest(
          serverUrl,
          `/api/workflows/${encodeURIComponent(workflow.id)}/plan`,
          {
            method: 'POST',
            body: JSON.stringify({
              cwd,
              cwdMode,
              ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
              ...(Object.keys(paramOverridesByNode).length > 0 ? { paramOverridesByNode } : {}),
              ...(opts.from ? { fromNodeId: opts.from } : {}),
              ...(opts.target.length > 0 ? { targetNodeIds: opts.target } : {}),
            }),
          }
        )) as { plan: WorkflowRunPlan };
        const plan = planRes.plan;

        if (!plan.ready && !opts.force) {
          console.error(
            JSON.stringify(
              {
                ok: false,
                error: 'Missing required workflow inputs or node parameters',
                workflowId: plan.workflowId,
                workflowName: plan.workflowName,
                missingInputs: plan.missingInputs,
                missingNodeParams: plan.missingNodeParams,
              },
              null,
              2
            )
          );
          process.exit(2);
        }

        const supMode = (opts.supervisorMode || 'external').trim().toLowerCase();
        if (supMode !== 'external' && supMode !== 'managed' && supMode !== 'none') {
          throw new Error(`Invalid --supervisor-mode "${opts.supervisorMode}". Use external | managed | none.`);
        }

        let supervisorPayload: Record<string, unknown> | undefined;
        if (supMode !== 'none') {
          const detected = supMode === 'external' ? detectExternalClientMetadata() : {};
          const clientLabel = opts.clientLabel?.trim() || detected.clientLabel;
          const externalUrl = opts.externalUrl?.trim() || detected.externalUrl;
          supervisorPayload = {
            enabled: true,
            mode: supMode,
            allowShell: opts.shell,
            allowToolInvocation: opts.toolInvocation,
            ...(opts.autoApproveTools ? { autoApproveTools: true } : {}),
            ...(opts.goal?.trim() ? { goal: opts.goal.trim() } : {}),
            ...(opts.systemPrompt?.trim() ? { systemPrompt: opts.systemPrompt.trim() } : {}),
            ...(clientLabel ? { clientLabel } : {}),
            ...(externalUrl ? { externalUrl } : {}),
            ...(supMode === 'external' && !opts.allowPresetSupervisors
              ? { disablePresetSupervisors: true }
              : {}),
          };
          if (opts.maxInterventions) {
            supervisorPayload.maxInterventions = Number.parseInt(opts.maxInterventions, 10);
          }
          if (opts.maxNodeRetries) {
            supervisorPayload.maxNodeRetries = Number.parseInt(opts.maxNodeRetries, 10);
          }
          if (opts.idleTimeout) {
            supervisorPayload.idleTimeoutMs = Number.parseInt(opts.idleTimeout, 10) * 1000;
          }
          if (opts.leaseTtl) {
            supervisorPayload.leaseTtlMs = Number.parseInt(opts.leaseTtl, 10) * 1000;
          }
        }

        const runRes = (await ctlRequest(
          serverUrl,
          `/api/workflows/${encodeURIComponent(workflow.id)}/runs`,
          {
            method: 'POST',
            body: JSON.stringify({
              ...(opts.name?.trim() ? { name: opts.name.trim() } : {}),
              inputs: plan.inputs,
              baseContext: plan.baseContext,
              ...(Object.keys(plan.paramOverridesByNode).length > 0
                ? { paramOverridesByNode: plan.paramOverridesByNode }
                : {}),
              ...(plan.includedNodeIds ? { includedNodeIds: plan.includedNodeIds } : {}),
              ...(opts.target.length > 0 ? { targetNodeIds: opts.target } : {}),
              ...(opts.from ? { fromNodeId: opts.from } : {}),
              ...(supervisorPayload ? { supervisor: supervisorPayload } : {}),
            }),
          }
        )) as {
          run: { id: string; name: string; status: string };
          supervisor?: { id?: string; mode?: string; status?: string };
        };

        const supervisorId = runRes.supervisor?.id;
        const webUrl = buildWebRunUrl(serverUrl, workflow.id, runRes.run.id, supervisorId);
        console.log(
          JSON.stringify(
            {
              ok: true,
              serverUrl,
              serverAutoStarted: serverInfo.started,
              webUrl,
              workflowId: workflow.id,
              workflowName: workflow.name,
              runId: runRes.run.id,
              runName: runRes.run.name,
              status: runRes.run.status,
              cwd: plan.cwd,
              ...(supervisorId ? { supervisorId } : {}),
              supervisorMode: supMode,
              ...(opts.goal?.trim() ? { goal: opts.goal.trim() } : {}),
              autoAppliedCwdBindings: plan.autoAppliedCwdBindings,
              nodes: plan.nodes,
            },
            null,
            2
          )
        );
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
  );

ctlCmd
  .command('inspect <workflowId> <runId>')
  .description('Inspect full run topology, node statuses, contexts, and tree summaries as JSON')
  .option('--supervisor <id>', 'Scope inspection to a specific supervisor session ID')
  .action(async (workflowId: string, runId: string, opts: { supervisor?: string }) => {
    const serverUrl = resolveControlServerUrl(ctlCmd.opts<{ server?: string }>().server);
    const qs = opts.supervisor ? `?supervisorId=${encodeURIComponent(opts.supervisor)}` : '';
    try {
      const data = await ctlRequest(
        serverUrl,
        `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/inspect${qs}`
      );
      console.log(JSON.stringify(data, null, 2));
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

ctlCmd
  .command('logs <workflowId> <runId> <nodeId>')
  .description('Read tailed logs for a node in a run')
  .option('--tail <lines>', 'Number of tail lines', '200')
  .option('--json', 'Output JSON payload', false)
  .action(async (workflowId: string, runId: string, nodeId: string, opts: { tail: string; json: boolean }) => {
    const serverUrl = resolveControlServerUrl(ctlCmd.opts<{ server?: string }>().server);
    try {
      const data = (await ctlRequest(
        serverUrl,
        `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/logs?tail=${encodeURIComponent(opts.tail)}`
      )) as { logs?: string };
      if (opts.json) {
        console.log(JSON.stringify(data, null, 2));
      } else {
        process.stdout.write(data.logs || '');
        if (data.logs && !data.logs.endsWith('\n')) process.stdout.write('\n');
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

ctlCmd
  .command('tree <workflowId> <runId> <nodeId>')
  .description('Read tree view document and stats for a node in a run')
  .action(async (workflowId: string, runId: string, nodeId: string) => {
    const serverUrl = resolveControlServerUrl(ctlCmd.opts<{ server?: string }>().server);
    try {
      const data = await ctlRequest(
        serverUrl,
        `/api/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}/tree?runId=${encodeURIComponent(runId)}`
      );
      console.log(JSON.stringify(data, null, 2));
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

ctlCmd
  .command('tree-select <workflowId> <runId> <nodeId>')
  .description('Select specific tree leaf/branch IDs on a tree-view node before rerunning')
  .requiredOption('--select <ids>', 'Comma-separated tree node IDs to enable (disables others)')
  .action(async (workflowId: string, runId: string, nodeId: string, opts: { select: string }) => {
    const serverUrl = resolveControlServerUrl(ctlCmd.opts<{ server?: string }>().server);
    const selectedIds = opts.select
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (selectedIds.length === 0) {
      console.error('At least one tree node ID is required via --select');
      process.exit(1);
    }
    try {
      const treePath = `/api/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(nodeId)}/tree`;
      const treeData = (await ctlRequest(
        serverUrl,
        `${treePath}?runId=${encodeURIComponent(runId)}`
      )) as { tree?: { root?: { id?: string } } };
      const rootId = treeData?.tree?.root?.id;
      if (rootId) {
        await ctlRequest(serverUrl, `${treePath}/selection?runId=${encodeURIComponent(runId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ nodeId: rootId, enabled: false, cascade: true }),
        });
      }
      const res = await ctlRequest(
        serverUrl,
        `${treePath}/selection?runId=${encodeURIComponent(runId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify({ nodeIds: selectedIds, enabled: true, cascade: true }),
        }
      );
      console.log(JSON.stringify(res, null, 2));
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

ctlCmd
  .command('run <workflowId> <runId> <nodeId>')
  .description('Run or rerun a specific node in a run')
  .option('--cascade', 'Continue running downstream nodes after this node succeeds', false)
  .option('--supervisor <id>', 'Associate action with an active supervisor session ID')
  .option(
    '--override <key=value>',
    'Override a node parameter for this run (repeatable)',
    (v, prev: string[]) => [...prev, v],
    [] as string[]
  )
  .action(
    async (
      workflowId: string,
      runId: string,
      nodeId: string,
      opts: { cascade: boolean; supervisor?: string; override: string[] }
    ) => {
      const serverUrl = resolveControlServerUrl(ctlCmd.opts<{ server?: string }>().server);
      const paramOverrides = parseInputArgs(opts.override);
      const qs = opts.supervisor ? `?supervisorId=${encodeURIComponent(opts.supervisor)}` : '';
      try {
        const data = await ctlRequest(
          serverUrl,
          `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/run${qs}`,
          {
            method: 'POST',
            body: JSON.stringify({
              cascade: opts.cascade,
              ...(Object.keys(paramOverrides).length > 0 ? { paramOverrides } : {}),
            }),
          }
        );
        console.log(JSON.stringify(data, null, 2));
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
  );

ctlCmd
  .command('follow-up <workflowId> <runId> <nodeId>')
  .description('Send follow-up input to a stateful node in a run')
  .requiredOption('--message <text>', 'Follow-up message to send')
  .option('--continue', 'Continue downstream nodes after follow-up succeeds', false)
  .option('--supervisor <id>', 'Associate action with an active supervisor session ID')
  .action(
    async (
      workflowId: string,
      runId: string,
      nodeId: string,
      opts: { message: string; continue: boolean; supervisor?: string }
    ) => {
      const serverUrl = resolveControlServerUrl(ctlCmd.opts<{ server?: string }>().server);
      const qs = opts.supervisor ? `?supervisorId=${encodeURIComponent(opts.supervisor)}` : '';
      try {
        const data = await ctlRequest(
          serverUrl,
          `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/follow-up${qs}`,
          {
            method: 'POST',
            body: JSON.stringify({
              input: opts.message,
              continueOnSuccess: opts.continue,
            }),
          }
        );
        console.log(JSON.stringify(data, null, 2));
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
  );

ctlCmd
  .command('continue <workflowId> <runId> <nodeId>')
  .description('Continue execution from a waiting/paused or stopped node')
  .option('--supervisor <id>', 'Associate action with an active supervisor session ID')
  .option('--summary <text>', 'Completion summary written to the waiting node output')
  .option('--output <text>', 'Completion output passed to downstream {{parent.output}}')
  .option('--context <json>', 'JSON object of context key-value pairs persisted on the node')
  .option('--external-url <url>', 'Optional external URL persisted on the node')
  .action(
    async (
      workflowId: string,
      runId: string,
      nodeId: string,
      opts: {
        supervisor?: string;
        summary?: string;
        output?: string;
        context?: string;
        externalUrl?: string;
      }
    ) => {
      const serverUrl = resolveControlServerUrl(ctlCmd.opts<{ server?: string }>().server);
      const qs = opts.supervisor ? `?supervisorId=${encodeURIComponent(opts.supervisor)}` : '';
      let parsedContext: Record<string, string> | undefined;
      if (opts.context?.trim()) {
        try {
          const obj = JSON.parse(opts.context);
          if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
            throw new Error('--context must be a JSON object');
          }
          parsedContext = {};
          for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
            if (v === undefined || v === null) continue;
            const s = typeof v === 'string' ? v.trim() : String(v).trim();
            if (s) parsedContext[k] = s;
          }
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exit(1);
        }
      }
      const bodyPayload: Record<string, unknown> = {
        ...(opts.summary?.trim() ? { summary: opts.summary.trim() } : {}),
        ...(opts.output?.trim() ? { output: opts.output.trim() } : {}),
        ...(parsedContext && Object.keys(parsedContext).length > 0 ? { context: parsedContext } : {}),
        ...(opts.externalUrl?.trim() ? { externalUrl: opts.externalUrl.trim() } : {}),
      };
      try {
        const data = await ctlRequest(
          serverUrl,
          `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/continue${qs}`,
          {
            method: 'POST',
            ...(Object.keys(bodyPayload).length > 0 ? { body: JSON.stringify(bodyPayload) } : {}),
          }
        );
        console.log(JSON.stringify(data, null, 2));
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
  );

ctlCmd
  .command('stop <workflowId> <runId> <nodeId>')
  .description('Stop an active or stalled node in a run')
  .action(async (workflowId: string, runId: string, nodeId: string) => {
    const serverUrl = resolveControlServerUrl(ctlCmd.opts<{ server?: string }>().server);
    try {
      const data = await ctlRequest(
        serverUrl,
        `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/stop`,
        { method: 'POST' }
      );
      console.log(JSON.stringify(data, null, 2));
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

const ctlSupervisorCmd = ctlCmd
  .command('supervisor')
  .description('External supervisor event-wait, progress reporting, and heartbeat commands');

ctlSupervisorCmd
  .command('wait <workflowId> <runId>')
  .description('Block until an actionable pipeline event, healthy completion, stop signal, or timeout occurs')
  .option('--supervisor <id>', 'Target supervisor session ID')
  .option('--timeout <seconds>', 'Max seconds to wait before returning a progress snapshot', '180')
  .option('--tail <lines>', 'Log tail lines to attach for affected nodes', '120')
  .option('--format <format>', 'Output format: markdown | json', 'markdown')
  .action(
    async (
      workflowId: string,
      runId: string,
      opts: { supervisor?: string; timeout: string; tail: string; format: string }
    ) => {
      const serverUrl = resolveControlServerUrl(ctlCmd.opts<{ server?: string }>().server);
      const timeoutSeconds = Number.parseInt(opts.timeout, 10) || 180;
      const logTailLines = Number.parseInt(opts.tail, 10) || 120;
      try {
        const result = await waitForSupervisorEvent({
          serverUrl,
          workflowId,
          runId,
          ...(opts.supervisor ? { supervisorId: opts.supervisor } : {}),
          timeoutSeconds,
          logTailLines,
        });
        if (opts.format === 'json') {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(formatWaitResultMarkdown(result));
        }
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
  );

ctlSupervisorCmd
  .command('report <workflowId> <runId>')
  .description('Report external supervisor status, diagnosis, actions, or completion to tmind Web UI')
  .option('--supervisor <id>', 'Target supervisor session ID')
  .option('--status <status>', 'Supervisor status: watching | diagnosing | acting | completed | escalated | paused | stopped | failed')
  .option('--summary <text>', 'Short human-readable summary shown in Web UI timeline')
  .option('--detail <text>', 'Optional expanded detail text')
  .option('--kind <kind>', 'Event kind: trigger | diagnosis | action | result | escalate | complete | system')
  .option('--action <action>', 'Action type: inspect | follow_up | run_node | continue_node | stop_node | tree_select | shell | wait | complete | escalate | note')
  .option('--node <nodeId>', 'Related workflow node ID')
  .option('--node-title <title>', 'Optional related node title')
  .option('--ok <bool>', 'Whether action/result succeeded (true | false)')
  .option('--increment-interventions', 'Increment intervention counter by 1', false)
  .option('--increment-node-retry <nodeId>', 'Increment retry counter for a node ID')
  .option('--escalation-reason <text>', 'Escalation reason when status=escalated')
  .option('--external-url <url>', 'Optional external session URL')
  .action(
    async (
      workflowId: string,
      runId: string,
      opts: {
        supervisor?: string;
        status?: string;
        summary?: string;
        detail?: string;
        kind?: string;
        action?: string;
        node?: string;
        nodeTitle?: string;
        ok?: string;
        incrementInterventions: boolean;
        incrementNodeRetry?: string;
        escalationReason?: string;
        externalUrl?: string;
      }
    ) => {
      const serverUrl = resolveControlServerUrl(ctlCmd.opts<{ server?: string }>().server);
      const qs = opts.supervisor ? `?supervisorId=${encodeURIComponent(opts.supervisor)}` : '';
      const payload = buildSupervisorReportPayload({
        supervisorId: opts.supervisor,
        status: opts.status,
        summary: opts.summary,
        detail: opts.detail,
        kind: opts.kind,
        action: opts.action,
        nodeId: opts.node,
        nodeTitle: opts.nodeTitle,
        ok: opts.ok,
        incrementInterventions: opts.incrementInterventions,
        incrementNodeRetry: opts.incrementNodeRetry,
        escalationReason: opts.escalationReason,
        externalUrl: opts.externalUrl,
      });
      try {
        const data = await ctlRequest(
          serverUrl,
          `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/supervisor/events${qs}`,
          {
            method: 'POST',
            body: JSON.stringify(payload),
          }
        );
        console.log(JSON.stringify(data, null, 2));
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
  );

ctlSupervisorCmd
  .command('heartbeat <workflowId> <runId>')
  .description('Renew external supervisor heartbeat lease')
  .option('--supervisor <id>', 'Target supervisor session ID')
  .action(async (workflowId: string, runId: string, opts: { supervisor?: string }) => {
    const serverUrl = resolveControlServerUrl(ctlCmd.opts<{ server?: string }>().server);
    try {
      const data = await ctlRequest(
        serverUrl,
        `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/supervisor/heartbeat`,
        {
          method: 'POST',
          body: JSON.stringify(opts.supervisor ? { supervisorId: opts.supervisor } : {}),
        }
      );
      console.log(JSON.stringify(data, null, 2));
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

ctlSupervisorCmd
  .command('tools <workflowId> <runId>')
  .description('List installed CLI plugins available for on-demand supervisor invocation')
  .option('--supervisor <id>', 'Target supervisor session ID')
  .option('--tool <toolId>', 'Filter to a single tool ID')
  .action(
    async (
      workflowId: string,
      runId: string,
      opts: { supervisor?: string; tool?: string }
    ) => {
      const serverUrl = resolveControlServerUrl(ctlCmd.opts<{ server?: string }>().server);
      const params = new URLSearchParams();
      if (opts.supervisor) params.set('supervisorId', opts.supervisor);
      if (opts.tool) params.set('toolId', opts.tool);
      const qs = params.toString() ? `?${params.toString()}` : '';
      try {
        const data = await ctlRequest(
          serverUrl,
          `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/supervisor/tools${qs}`
        );
        console.log(JSON.stringify(data, null, 2));
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
  );

ctlCmd
  .command('invoke-tool <workflowId> <runId> <toolId>')
  .description('Invoke an installed CLI plugin on demand without attaching it to the canvas')
  .option('--supervisor <id>', 'Target supervisor session ID')
  .option('--node <nodeId>', 'Associate invocation with a node to inherit its ancestor context')
  .option('--cwd <dir>', 'Working directory passed as context.cwd')
  .option('--params <json>', 'JSON object of tool parameters')
  .option('--reason <text>', 'Short reason shown in supervisor timeline / confirmation prompt')
  .option('--auto-approve', 'Request auto-approval if allowed by workflow/global policy', false)
  .option('--no-wait', 'Return immediately after starting the ToolRun without waiting for completion')
  .option('--timeout <seconds>', 'Max seconds to wait for tool completion', '300')
  .action(
    async (
      workflowId: string,
      runId: string,
      toolId: string,
      opts: {
        supervisor?: string;
        node?: string;
        cwd?: string;
        params?: string;
        reason?: string;
        autoApprove: boolean;
        wait: boolean;
        timeout: string;
      }
    ) => {
      const serverUrl = resolveControlServerUrl(ctlCmd.opts<{ server?: string }>().server);
      let parsedParams: Record<string, unknown> = {};
      if (opts.params?.trim()) {
        try {
          const obj = JSON.parse(opts.params);
          if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
            throw new Error('--params must be a JSON object');
          }
          parsedParams = obj as Record<string, unknown>;
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exit(1);
        }
      }

      const qs = opts.supervisor ? `?supervisorId=${encodeURIComponent(opts.supervisor)}` : '';
      try {
        const res = (await ctlRequest(
          serverUrl,
          `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/supervisor/invoke-tool${qs}`,
          {
            method: 'POST',
            body: JSON.stringify({
              ...(opts.supervisor ? { supervisorId: opts.supervisor } : {}),
              toolId,
              ...(opts.node ? { nodeId: opts.node } : {}),
              ...(opts.cwd ? { cwd: path.resolve(opts.cwd) } : {}),
              params: parsedParams,
              ...(opts.reason ? { reason: opts.reason } : {}),
              ...(opts.autoApprove ? { autoApprove: true } : {}),
            }),
          }
        )) as {
          ok: boolean;
          status: string;
          toolRun?: { id: string; status: string; state?: { status?: string } };
          approval?: unknown;
        };

        if (res.status !== 'started' || !opts.wait || !res.toolRun?.id) {
          console.log(JSON.stringify(res, null, 2));
          return;
        }

        const timeoutMs = Math.max(1, (Number.parseInt(opts.timeout, 10) || 300) * 1000);
        const deadline = Date.now() + timeoutMs;
        let latest = res.toolRun;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 300));
          const poll = (await ctlRequest(
            serverUrl,
            `/api/tool-runs/${encodeURIComponent(res.toolRun.id)}`
          )) as { toolRun: { id: string; status: string; state?: { status?: string } } };
          latest = poll.toolRun;
          const st = latest?.state?.status || latest?.status;
          if (st && st !== 'running' && st !== 'idle') {
            break;
          }
        }
        console.log(JSON.stringify({ ok: true, status: latest.status, toolRun: latest }, null, 2));
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
  );

ctlCmd
  .command('supervise <workflowId> <runId>')
  .description('Attach, guide, inspect, or stop a supervisor session on a run')
  .option('--supervisor <id>', 'Target a specific supervisor session ID')
  .option('--mode <mode>', 'Supervisor mode: managed | external', 'managed')
  .option('--client-label <label>', 'Display label for external supervisor')
  .option('--external-url <url>', 'Optional URL of the external supervisor session')
  .option('--fresh', 'Start a brand new supervisor thread instead of resuming', false)
  .option('--scope <nodeIds>', 'Comma-separated node IDs to monitor')
  .option('--goal <text>', 'Goal for the supervisor')
  .option('--system-prompt <text>', 'Explicit supervisor rules/system prompt')
  .option('--max-interventions <n>', 'Max intervention rounds')
  .option('--max-node-retries <n>', 'Max retries per node')
  .option('--idle-timeout <seconds>', 'Stall idle timeout in seconds')
  .option('--auto-approve-tools', 'Allow confirm-policy tools to execute without manual confirmation', false)
  .option('--no-tool-invocation', 'Disable on-demand plugin tool invocation')
  .option('--no-shell', 'Disable direct shell environment repair')
  .option('--guidance <text>', 'Send live guidance to the supervisor')
  .option('--stop', 'Pause/stop the supervisor', false)
  .option('--status', 'Print current supervisor status and events', false)
  .action(
    async (
      workflowId: string,
      runId: string,
      opts: {
        supervisor?: string;
        mode: string;
        clientLabel?: string;
        externalUrl?: string;
        fresh: boolean;
        scope?: string;
        goal?: string;
        systemPrompt?: string;
        maxInterventions?: string;
        maxNodeRetries?: string;
        idleTimeout?: string;
        autoApproveTools: boolean;
        toolInvocation: boolean;
        shell: boolean;
        guidance?: string;
        stop: boolean;
        status: boolean;
      }
    ) => {
      const serverUrl = resolveControlServerUrl(ctlCmd.opts<{ server?: string }>().server);
      const base = `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/supervisor`;
      const supQuery = opts.supervisor ? `?supervisorId=${encodeURIComponent(opts.supervisor)}` : '';
      try {
        if (opts.status) {
          const data = await ctlRequest(serverUrl, `${base}${supQuery}`);
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        if (opts.stop) {
          const data = await ctlRequest(serverUrl, `${base}/stop`, {
            method: 'POST',
            body: JSON.stringify(opts.supervisor ? { supervisorId: opts.supervisor } : {}),
          });
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        if (opts.guidance) {
          const data = await ctlRequest(serverUrl, `${base}/guidance`, {
            method: 'POST',
            body: JSON.stringify({
              message: opts.guidance,
              ...(opts.supervisor ? { supervisorId: opts.supervisor } : {}),
            }),
          });
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const mode = opts.mode === 'external' ? 'external' : 'managed';
        const detected = mode === 'external' ? detectExternalClientMetadata() : {};
        const clientLabel = opts.clientLabel?.trim() || detected.clientLabel;
        const externalUrl = opts.externalUrl?.trim() || detected.externalUrl;
        const payload: Record<string, unknown> = {
          enabled: true,
          mode,
          allowShell: opts.shell,
          allowToolInvocation: opts.toolInvocation,
          ...(opts.autoApproveTools ? { autoApproveTools: true } : {}),
          ...(opts.supervisor ? { supervisorId: opts.supervisor } : {}),
          ...(opts.fresh ? { fresh: true } : {}),
          ...(clientLabel ? { clientLabel } : {}),
          ...(externalUrl ? { externalUrl } : {}),
        };
        if (opts.scope) {
          const scopeNodeIds = opts.scope
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          if (scopeNodeIds.length > 0) payload.scopeNodeIds = scopeNodeIds;
        }
        if (opts.goal) payload.goal = opts.goal;
        if (opts.systemPrompt) payload.systemPrompt = opts.systemPrompt;
        if (opts.maxInterventions) payload.maxInterventions = Number.parseInt(opts.maxInterventions, 10);
        if (opts.maxNodeRetries) payload.maxNodeRetries = Number.parseInt(opts.maxNodeRetries, 10);
        if (opts.idleTimeout) payload.idleTimeoutMs = Number.parseInt(opts.idleTimeout, 10) * 1000;
        const data = await ctlRequest(serverUrl, `${base}/start`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        console.log(JSON.stringify(data, null, 2));
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
  );

const ctlToolCmd = ctlCmd
  .command('tool')
  .description('Discover, preflight, run, and control standalone CLI plugins via tmind server');

ctlToolCmd
  .command('list')
  .description('List installed CLI plugins from tmind server')
  .option('--check', 'Verify whether underlying CLIs are installed', false)
  .option('--runnable', 'Only list plugins that can be executed standalone (oneshot / daemon)', false)
  .option('--no-auto-start', 'Do not auto-start tmind server if offline')
  .option('--json', 'Output JSON payload', false)
  .action(
    async (opts: { check: boolean; runnable: boolean; autoStart: boolean; json: boolean }) => {
      try {
        const { serverUrl } = await ensureServerReady({
          explicitUrl: ctlCmd.opts<{ server?: string }>().server,
          autoStart: opts.autoStart,
          cliEntryPath: __filename,
        });
        const qs = opts.check ? '?check=1' : '';
        const res = (await ctlRequest(serverUrl, `/api/tools${qs}`)) as {
          tools?: InstalledTool[];
        };
        const rawTools = Array.isArray(res.tools) ? res.tools : [];
        const tools = opts.runnable
          ? rawTools.filter((t) => isToolRunnableStandalone(t.manifest))
          : rawTools;

        if (opts.json) {
          console.log(
            JSON.stringify(
              {
                serverUrl,
                tools: tools.map((t) => {
                  const m = t.manifest;
                  const runnable = isToolRunnableStandalone(m);
                  const requiresConfirmation =
                    m.supervisorInvocation === 'confirm' || m.allowSupervisorContinue === false;
                  return {
                    id: m.id,
                    name: m.name,
                    ...(m.description ? { description: m.description } : {}),
                    category: m.category,
                    mode: m.mode,
                    scope: t.scope,
                    runnable,
                    requiresConfirmation,
                    supervisorInvocation: resolveToolSupervisorInvocation(m),
                    ...(t.available !== undefined ? { available: t.available } : {}),
                    ...(m.capabilities?.length ? { capabilities: m.capabilities } : {}),
                    hasFollowUp: Boolean(m.followUp),
                    hasCleanup: Boolean(m.cleanup),
                    hasConfigure: Boolean(m.configure),
                    paramCount: m.params?.length || 0,
                    requiredParams: (m.params || [])
                      .filter((p) => p.required)
                      .map((p) => p.key),
                  };
                }),
              },
              null,
              2
            )
          );
          return;
        }

        if (tools.length === 0) {
          console.log('No CLI plugins installed. Run: tmind tool install <manifest-path-or-dir>');
          return;
        }
        for (const item of tools) {
          const status = opts.check
            ? item.available
              ? `${item.manifest.mode}/ready`
              : `${item.manifest.mode}/missing`
            : item.manifest.mode;
          const desc = item.manifest.description ? `\t${item.manifest.description}` : '';
          console.log(
            `${item.manifest.id}\t${item.manifest.category}\t${item.manifest.name}\t[${status}]${desc}`
          );
        }
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
  );

ctlToolCmd
  .command('plan <tool>')
  .description('Resolve a CLI plugin, check availability, evaluate parameter defaults/visibility, and report missing required params')
  .option('--cwd <dir>', 'Working directory passed as context.cwd (defaults to inherited --from-run cwd or current directory)')
  .option(
    '--from-run <runId>',
    'Inherit resolvedContext and cwd from a previous standalone tool run (repeatable)',
    (v, prev: string[]) => [...prev, v],
    [] as string[]
  )
  .option('--context <json>', 'JSON object of extra baseContext key-value pairs')
  .option(
    '--param <key=value>',
    'Provide a tool parameter value (repeatable)',
    (v, prev: string[]) => [...prev, v],
    [] as string[]
  )
  .option('--params <json>', 'JSON object of tool parameters')
  .option('--no-check', 'Skip checking underlying CLI availability')
  .option('--options', 'Resolve dynamic optionsCommand choices for select/multiselect params', false)
  .option('--no-auto-start', 'Do not auto-start tmind server if offline')
  .option('--json', 'Output JSON payload', true)
  .action(
    async (
      toolRef: string,
      opts: {
        cwd?: string;
        fromRun: string[];
        context?: string;
        param: string[];
        params?: string;
        check: boolean;
        options: boolean;
        autoStart: boolean;
        json: boolean;
      }
    ) => {
      try {
        const { serverUrl } = await ensureServerReady({
          explicitUrl: ctlCmd.opts<{ server?: string }>().server,
          autoStart: opts.autoStart,
          cliEntryPath: __filename,
        });
        const tool = await resolveRemoteTool(serverUrl, toolRef, { check: opts.check });
        const { cwd, baseContext } = await resolveChainedToolContext(serverUrl, {
          fromRuns: opts.fromRun,
          rawContextJson: opts.context,
          explicitCwd: opts.cwd,
        });
        const rawParams = parseToolParamsInput(opts.params, opts.param);

        let optionsByKey: Record<string, ToolParamOption[]> | undefined;
        if (opts.options) {
          const optRes = (await ctlRequest(
            serverUrl,
            `/api/tools/${encodeURIComponent(tool.manifest.id)}/options`,
            {
              method: 'POST',
              body: JSON.stringify({
                scope: 'params',
                context: baseContext,
              }),
            }
          )) as { optionsByKey?: Record<string, ToolParamOption[]> };
          optionsByKey = optRes.optionsByKey;
        }

        const plan = planStandaloneToolRun(tool, {
          cwd,
          baseContext,
          params: rawParams,
          ...(optionsByKey ? { optionsByKey } : {}),
        });
        console.log(JSON.stringify({ serverUrl, ...plan }, null, 2));
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
  );

ctlToolCmd
  .command('run <tool>')
  .description('Run an installed CLI plugin standalone via tmind server (visible in Web UI)')
  .option('--cwd <dir>', 'Working directory passed as context.cwd (defaults to inherited --from-run cwd or current directory)')
  .option(
    '--from-run <runId>',
    'Inherit resolvedContext and cwd from a previous standalone tool run (repeatable)',
    (v, prev: string[]) => [...prev, v],
    [] as string[]
  )
  .option('--context <json>', 'JSON object of extra baseContext key-value pairs')
  .option('--name <label>', 'Optional display label for this tool run')
  .option(
    '--param <key=value>',
    'Provide a tool parameter value (repeatable)',
    (v, prev: string[]) => [...prev, v],
    [] as string[]
  )
  .option('--params <json>', 'JSON object of tool parameters')
  .option('--force', 'Start even if required parameters appear missing in preflight', false)
  .option('--no-wait', 'Return immediately after starting without waiting for completion')
  .option('--timeout <seconds>', 'Max seconds to wait for completion / ready / waiting', '300')
  .option('--tail <lines>', 'Output tail lines included in result', '120')
  .option('--format <format>', 'Output format when waiting: json | markdown', 'json')
  .option('--no-auto-start', 'Do not auto-start tmind server if offline')
  .action(
    async (
      toolRef: string,
      opts: {
        cwd?: string;
        fromRun: string[];
        context?: string;
        name?: string;
        param: string[];
        params?: string;
        force: boolean;
        wait: boolean;
        timeout: string;
        tail: string;
        format: string;
        autoStart: boolean;
      }
    ) => {
      try {
        const serverInfo = await ensureServerReady({
          explicitUrl: ctlCmd.opts<{ server?: string }>().server,
          autoStart: opts.autoStart,
          cliEntryPath: __filename,
        });
        const { serverUrl } = serverInfo;
        const tool = await resolveRemoteTool(serverUrl, toolRef, { check: false });
        const { cwd, baseContext } = await resolveChainedToolContext(serverUrl, {
          fromRuns: opts.fromRun,
          rawContextJson: opts.context,
          explicitCwd: opts.cwd,
        });
        const rawParams = parseToolParamsInput(opts.params, opts.param);
        const plan = planStandaloneToolRun(tool, { cwd, baseContext, params: rawParams });

        if (!plan.runnable) {
          console.error(plan.unrunnableReason || `Tool "${tool.manifest.id}" cannot be run standalone.`);
          process.exit(1);
        }

        if (plan.missingParams.length > 0 && !opts.force) {
          console.error(
            JSON.stringify(
              {
                ok: false,
                error: 'Missing required tool parameters',
                toolId: tool.manifest.id,
                toolName: tool.manifest.name,
                missingParams: plan.missingParams,
              },
              null,
              2
            )
          );
          process.exit(2);
        }

        const startRes = (await ctlRequest(
          serverUrl,
          `/api/tools/${encodeURIComponent(tool.manifest.id)}/runs`,
          {
            method: 'POST',
            body: JSON.stringify({
              params: plan.resolvedParams,
              cwd,
              baseContext: plan.baseContext,
              ...(opts.name?.trim() ? { name: opts.name.trim() } : {}),
            }),
          }
        )) as { toolRun: ToolRun };

        const toolRun = startRes.toolRun;
        const webUrl = buildWebToolRunUrl(serverUrl, toolRun.id);

        if (!opts.wait) {
          console.log(
            JSON.stringify(
              {
                ok: true,
                started: true,
                serverUrl,
                serverAutoStarted: serverInfo.started,
                webUrl,
                runId: toolRun.id,
                toolId: toolRun.toolId,
                toolName: toolRun.toolName,
                name: toolRun.name,
                cwd: toolRun.cwd,
                status: toolRun.status,
              },
              null,
              2
            )
          );
          return;
        }

        const timeoutSeconds = Number.parseInt(opts.timeout, 10) || 300;
        const tailLines = Number.parseInt(opts.tail, 10) || 120;
        const result = await waitForStandaloneToolRun({
          serverUrl,
          runId: toolRun.id,
          timeoutSeconds,
          tailLines,
          manifest: tool.manifest,
        });

        if (opts.format === 'markdown') {
          console.log(formatStandaloneToolResultMarkdown(result));
        } else {
          console.log(JSON.stringify(result, null, 2));
        }
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
  );

ctlToolCmd
  .command('wait <runId>')
  .description('Wait until a running standalone CLI plugin reaches success, ready, waiting, failed, stopped, or timeout')
  .option('--timeout <seconds>', 'Max seconds to wait before returning a snapshot', '180')
  .option('--tail <lines>', 'Output tail lines included in result', '120')
  .option('--format <format>', 'Output format: json | markdown', 'json')
  .option('--no-auto-start', 'Do not auto-start tmind server if offline')
  .action(
    async (
      runId: string,
      opts: { timeout: string; tail: string; format: string; autoStart: boolean }
    ) => {
      try {
        const { serverUrl } = await ensureServerReady({
          explicitUrl: ctlCmd.opts<{ server?: string }>().server,
          autoStart: opts.autoStart,
          cliEntryPath: __filename,
        });
        const initial = (await ctlRequest(
          serverUrl,
          `/api/tool-runs/${encodeURIComponent(runId)}`
        )) as { toolRun: ToolRun };
        const toolsRes = (await ctlRequest(serverUrl, '/api/tools')) as {
          tools?: InstalledTool[];
        };
        const manifest = (toolsRes.tools || []).find(
          (t) => t.manifest.id === initial.toolRun.toolId
        )?.manifest;

        const timeoutSeconds = Number.parseInt(opts.timeout, 10) || 180;
        const tailLines = Number.parseInt(opts.tail, 10) || 120;
        const result = await waitForStandaloneToolRun({
          serverUrl,
          runId,
          timeoutSeconds,
          tailLines,
          manifest,
        });

        if (opts.format === 'markdown') {
          console.log(formatStandaloneToolResultMarkdown(result));
        } else {
          console.log(JSON.stringify(result, null, 2));
        }
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
  );

ctlToolCmd
  .command('status <runId>')
  .description('Inspect the current state, resolved context, links, and output tail of a standalone tool run')
  .option('--tail <lines>', 'Output tail lines included in result', '120')
  .option('--format <format>', 'Output format: json | markdown', 'json')
  .option('--no-auto-start', 'Do not auto-start tmind server if offline')
  .action(
    async (runId: string, opts: { tail: string; format: string; autoStart: boolean }) => {
      try {
        const { serverUrl } = await ensureServerReady({
          explicitUrl: ctlCmd.opts<{ server?: string }>().server,
          autoStart: opts.autoStart,
          cliEntryPath: __filename,
        });
        const data = (await ctlRequest(
          serverUrl,
          `/api/tool-runs/${encodeURIComponent(runId)}`
        )) as { toolRun: ToolRun };
        const toolsRes = (await ctlRequest(serverUrl, '/api/tools')) as {
          tools?: InstalledTool[];
        };
        const manifest = (toolsRes.tools || []).find(
          (t) => t.manifest.id === data.toolRun.toolId
        )?.manifest;

        const tailLines = Number.parseInt(opts.tail, 10) || 120;
        const result = buildStandaloneToolRunResult({
          serverUrl,
          toolRun: data.toolRun,
          tailLines,
          manifest,
        });

        if (opts.format === 'markdown') {
          console.log(formatStandaloneToolResultMarkdown(result));
        } else {
          console.log(JSON.stringify(result, null, 2));
        }
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
  );

ctlToolCmd
  .command('logs <runId>')
  .description('Read tailed output logs of a standalone tool run')
  .option('--tail <lines>', 'Number of tail lines', '200')
  .option('--json', 'Output JSON payload', false)
  .option('--no-auto-start', 'Do not auto-start tmind server if offline')
  .action(async (runId: string, opts: { tail: string; json: boolean; autoStart: boolean }) => {
    try {
      const { serverUrl } = await ensureServerReady({
        explicitUrl: ctlCmd.opts<{ server?: string }>().server,
        autoStart: opts.autoStart,
        cliEntryPath: __filename,
      });
      const data = (await ctlRequest(
        serverUrl,
        `/api/tool-runs/${encodeURIComponent(runId)}`
      )) as { toolRun: ToolRun };
      const maxLines = Number.parseInt(opts.tail, 10) || 200;
      const logs = tailTextLines(data.toolRun.state?.output, maxLines, 200_000);
      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              runId: data.toolRun.id,
              toolId: data.toolRun.toolId,
              status: data.toolRun.status,
              webUrl: buildWebToolRunUrl(serverUrl, data.toolRun.id),
              ...(data.toolRun.state?.logFile ? { logFile: data.toolRun.state.logFile } : {}),
              logs,
            },
            null,
            2
          )
        );
      } else {
        process.stdout.write(logs);
        if (logs && !logs.endsWith('\n')) process.stdout.write('\n');
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

ctlToolCmd
  .command('follow-up <runId>')
  .description('Send follow-up input to a stateful or waiting standalone tool run')
  .requiredOption('--message <text>', 'Follow-up input to send')
  .option('--no-wait', 'Return immediately after sending follow-up without waiting')
  .option('--timeout <seconds>', 'Max seconds to wait for follow-up completion', '180')
  .option('--tail <lines>', 'Output tail lines included in result', '120')
  .option('--format <format>', 'Output format when waiting: json | markdown', 'json')
  .option('--no-auto-start', 'Do not auto-start tmind server if offline')
  .action(
    async (
      runId: string,
      opts: {
        message: string;
        wait: boolean;
        timeout: string;
        tail: string;
        format: string;
        autoStart: boolean;
      }
    ) => {
      try {
        const { serverUrl } = await ensureServerReady({
          explicitUrl: ctlCmd.opts<{ server?: string }>().server,
          autoStart: opts.autoStart,
          cliEntryPath: __filename,
        });
        const before = (await ctlRequest(
          serverUrl,
          `/api/tool-runs/${encodeURIComponent(runId)}`
        )) as { toolRun: ToolRun };
        const prevUpdatedAt = before.toolRun.updatedAt;
        const prevOutputLen = (before.toolRun.state?.output || '').length;

        const res = await ctlRequest(
          serverUrl,
          `/api/tool-runs/${encodeURIComponent(runId)}/follow-up`,
          {
            method: 'POST',
            body: JSON.stringify({ input: opts.message }),
          }
        );

        if (!opts.wait) {
          console.log(
            JSON.stringify(
              {
                ...(res as Record<string, unknown>),
                runId,
                webUrl: buildWebToolRunUrl(serverUrl, runId),
              },
              null,
              2
            )
          );
          return;
        }

        // Wait briefly for the async follow-up command to transition to running or update state
        const startDeadline = Date.now() + 2000;
        while (Date.now() < startDeadline) {
          const check = (await ctlRequest(
            serverUrl,
            `/api/tool-runs/${encodeURIComponent(runId)}`
          )) as { toolRun: ToolRun };
          const st = check.toolRun.state?.status || check.toolRun.status;
          const outLen = (check.toolRun.state?.output || '').length;
          if (
            st === 'running' ||
            check.toolRun.updatedAt !== prevUpdatedAt ||
            outLen !== prevOutputLen
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 80));
        }

        const toolsRes = (await ctlRequest(serverUrl, '/api/tools')) as {
          tools?: InstalledTool[];
        };
        const manifest = (toolsRes.tools || []).find(
          (t) => t.manifest.id === before.toolRun.toolId
        )?.manifest;

        const timeoutSeconds = Number.parseInt(opts.timeout, 10) || 180;
        const tailLines = Number.parseInt(opts.tail, 10) || 120;
        const result = await waitForStandaloneToolRun({
          serverUrl,
          runId,
          timeoutSeconds,
          tailLines,
          manifest,
        });

        if (opts.format === 'markdown') {
          console.log(formatStandaloneToolResultMarkdown(result));
        } else {
          console.log(JSON.stringify(result, null, 2));
        }
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    }
  );

ctlToolCmd
  .command('stop <runId>')
  .description('Stop an active or daemon standalone tool run')
  .option('--no-auto-start', 'Do not auto-start tmind server if offline')
  .action(async (runId: string, opts: { autoStart: boolean }) => {
    try {
      const { serverUrl } = await ensureServerReady({
        explicitUrl: ctlCmd.opts<{ server?: string }>().server,
        autoStart: opts.autoStart,
        cliEntryPath: __filename,
      });
      const data = (await ctlRequest(
        serverUrl,
        `/api/tool-runs/${encodeURIComponent(runId)}/stop`,
        { method: 'POST' }
      )) as { ok: boolean; toolRun: ToolRun };
      console.log(
        JSON.stringify(
          {
            ok: data.ok,
            runId: data.toolRun.id,
            toolId: data.toolRun.toolId,
            status: data.toolRun.status,
            webUrl: buildWebToolRunUrl(serverUrl, data.toolRun.id),
          },
          null,
          2
        )
      );
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

ctlToolCmd
  .command('cleanup <runId>')
  .description('Run the cleanup command declared by a standalone tool run')
  .option('--force', 'Force cleanup when normal cleanup requires confirmation', false)
  .option('--no-auto-start', 'Do not auto-start tmind server if offline')
  .action(async (runId: string, opts: { force: boolean; autoStart: boolean }) => {
    try {
      const { serverUrl } = await ensureServerReady({
        explicitUrl: ctlCmd.opts<{ server?: string }>().server,
        autoStart: opts.autoStart,
        cliEntryPath: __filename,
      });
      const data = await ctlRequest(
        serverUrl,
        `/api/tool-runs/${encodeURIComponent(runId)}/cleanup`,
        {
          method: 'POST',
          body: JSON.stringify({ force: opts.force }),
        }
      );
      console.log(JSON.stringify(data, null, 2));
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

ctlToolCmd
  .command('runs')
  .description('List recent standalone tool runs on tmind server')
  .option('--json', 'Output JSON payload', false)
  .option('--no-auto-start', 'Do not auto-start tmind server if offline')
  .action(async (opts: { json: boolean; autoStart: boolean }) => {
    try {
      const { serverUrl } = await ensureServerReady({
        explicitUrl: ctlCmd.opts<{ server?: string }>().server,
        autoStart: opts.autoStart,
        cliEntryPath: __filename,
      });
      const res = (await ctlRequest(serverUrl, '/api/tool-runs')) as {
        toolRuns?: ToolRunSummary[];
      };
      const runs = Array.isArray(res.toolRuns) ? res.toolRuns : [];
      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              serverUrl,
              toolRuns: runs.map((r) => ({
                ...r,
                webUrl: buildWebToolRunUrl(serverUrl, r.id),
              })),
            },
            null,
            2
          )
        );
        return;
      }
      if (runs.length === 0) {
        console.log('No standalone tool runs found.');
        return;
      }
      for (const r of runs) {
        console.log(`${r.id}\t${r.toolId}\t[${r.status}]\t${r.name}`);
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
  });

const skillCmd = program
  .command('skill')
  .description('Install or locate universal Agent Skills for driving tmind from any coding agent');

skillCmd
  .command('path')
  .description('Print path to built-in tmind skills directory')
  .action(() => {
    const dir = resolveBuiltinSkillsDir();
    if (!dir) {
      console.error('Built-in skills directory not found.');
      process.exit(1);
    }
    console.log(dir);
  });

skillCmd
  .command('install')
  .description('Install built-in tmind skills (e.g. tmind-pipeline, tmind-tool) into an Agent skills directory')
  .option(
    '--dir <path>',
    'Target skills directory (defaults to ~/.agents/skills; e.g. ~/.claude/skills or ~/.pi/agent/skills)'
  )
  .option('--force', 'Overwrite existing skill files', false)
  .action((opts: { dir?: string; force: boolean }) => {
    const srcRoot = resolveBuiltinSkillsDir();
    if (!srcRoot) {
      console.error('Built-in skills directory not found.');
      process.exit(1);
    }
    const rawTarget = opts.dir?.trim() || path.join(os.homedir(), '.agents', 'skills');
    const targetRoot = rawTarget.startsWith('~/')
      ? path.join(os.homedir(), rawTarget.slice(2))
      : path.resolve(rawTarget);
    fs.mkdirSync(targetRoot, { recursive: true });

    const entries = fs.readdirSync(srcRoot, { withFileTypes: true });
    let installedCount = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const srcSkillFile = path.join(srcRoot, entry.name, 'SKILL.md');
      if (!fs.existsSync(srcSkillFile)) continue;
      const destDir = path.join(targetRoot, entry.name);
      const destSkillFile = path.join(destDir, 'SKILL.md');
      if (fs.existsSync(destSkillFile) && !opts.force) {
        console.log(`skipped ${entry.name} (already exists at ${destSkillFile}; pass --force to overwrite)`);
        continue;
      }
      fs.mkdirSync(destDir, { recursive: true });
      fs.copyFileSync(srcSkillFile, destSkillFile);
      console.log(`installed ${entry.name} -> ${destSkillFile}`);
      installedCount += 1;
    }
    if (installedCount === 0) {
      console.log(`No new skills installed in ${targetRoot}.`);
    }
  });

program.parseAsync(process.argv);
