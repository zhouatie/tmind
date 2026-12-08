#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { Command } from 'commander';
import {
  ExecutionEngine,
  RunStore,
  TemplateStore,
  ToolRegistry,
  WorkflowStore,
  type NodeLogEvent,
  type NodeRuntimeState,
} from '@tmind/core';
import { startServer } from '@tmind/server';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveWebDistDir(): string | undefined {
  const candidates = [
    path.resolve(__dirname, '../../web/dist'),
    path.resolve(__dirname, '../web-dist'),
  ];
  return candidates.find((p) => fs.existsSync(path.join(p, 'index.html')));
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
  .option('-p, --port <port>', 'Web server port', '3456')
  .option('--host <host>', 'Web server host', '127.0.0.1')
  .option('--no-open', 'Do not open browser automatically')
  .action(async (opts: { port: string; host: string; open: boolean }) => {
    const port = Number.parseInt(opts.port, 10) || 3456;
    const webDistDir = resolveWebDistDir();
    const running = await startServer({
      port,
      host: opts.host,
      webDistDir,
      workspaceCwd: process.cwd(),
    });

    console.log(`tmind running at ${running.url}`);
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
      const run = runStore.create(doc, {
        name: opts.name,
        inputs,
        paramOverridesByNode: overrides,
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

program.parseAsync(process.argv);
