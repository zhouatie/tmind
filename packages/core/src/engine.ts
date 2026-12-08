import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { ensureDir, getRunsDir } from './paths.js';
import { renderTemplate } from './template.js';
import { ToolRegistry } from './tool-registry.js';
import { extractRuntimeProvides, resolveNodeContext } from './workflow-store.js';
import type {
  NodeLogEvent,
  NodeRuntimeState,
  RunWorkflowResult,
  ToolManifest,
  WorkflowDocument,
} from './types.js';

const MAX_OUTPUT_CHARS = 200_000;

export interface RunNodeOptions {
  paramOverrides?: Record<string, unknown>;
}

export interface RunWorkflowOptions {
  fromNodeId?: string;
  paramOverridesByNode?: Record<string, Record<string, unknown>>;
  keepDaemons?: boolean;
}

function stateKey(workflowId: string, nodeId: string): string {
  return `${workflowId}:${nodeId}`;
}

function killProcessGroup(pid: number): Promise<void> {
  return new Promise((resolve) => {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        resolve();
        return;
      }
    }

    const timer = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already exited
        }
      }
      resolve();
    }, 1500);

    timer.unref?.();
    setTimeout(() => {
      clearTimeout(timer);
      resolve();
    }, 250).unref?.();
  });
}

function readContextFile(filePath: string): Record<string, string> | undefined {
  if (!fs.existsSync(filePath)) {
    return undefined;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf-8').trim();
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined;
    }
    const result: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v === undefined || v === null) continue;
      const str = typeof v === 'string' ? v.trim() : String(v).trim();
      if (str) {
        result[k] = str;
      }
    }
    return Object.keys(result).length > 0 ? result : undefined;
  } catch {
    return undefined;
  }
}

export class ExecutionEngine extends EventEmitter {
  private readonly registry: ToolRegistry;
  private readonly states = new Map<string, NodeRuntimeState>();
  private readonly children = new Map<string, ChildProcess>();

  constructor(registry: ToolRegistry) {
    super();
    this.registry = registry;
  }

  getNodeState(workflowId: string, nodeId: string): NodeRuntimeState | undefined {
    return this.states.get(stateKey(workflowId, nodeId));
  }

  getWorkflowStates(workflowId: string): Record<string, NodeRuntimeState> {
    const result: Record<string, NodeRuntimeState> = {};
    const prefix = `${workflowId}:`;
    for (const [k, v] of this.states.entries()) {
      if (k.startsWith(prefix)) {
        result[v.nodeId] = v;
      }
    }
    return result;
  }

  private emitState(state: NodeRuntimeState): void {
    this.states.set(stateKey(state.workflowId, state.nodeId), state);
    this.emit('node:state', state);
  }

  private emitLog(event: NodeLogEvent): void {
    this.emit('node:log', event);
  }

  async stopNode(workflowId: string, nodeId: string): Promise<void> {
    const key = stateKey(workflowId, nodeId);
    const child = this.children.get(key);
    const current = this.states.get(key);

    if (child && child.pid) {
      this.children.delete(key);
      await killProcessGroup(child.pid);
    }

    if (current && (current.status === 'running' || current.status === 'ready')) {
      this.emitState({
        ...current,
        status: 'stopped',
        endedAt: new Date().toISOString(),
      });
    }
  }

  async stopWorkflow(workflowId: string): Promise<void> {
    const prefix = `${workflowId}:`;
    const nodeIds: string[] = [];
    for (const key of this.children.keys()) {
      if (key.startsWith(prefix)) {
        nodeIds.push(key.slice(prefix.length));
      }
    }
    await Promise.all(nodeIds.map((nodeId) => this.stopNode(workflowId, nodeId)));
  }

  clearWorkflowStates(workflowId: string): void {
    const prefix = `${workflowId}:`;
    for (const key of Array.from(this.states.keys())) {
      if (key.startsWith(prefix)) {
        this.states.delete(key);
      }
    }
  }

  async stopAll(): Promise<void> {
    const keys = Array.from(this.children.keys());
    await Promise.all(
      keys.map((key) => {
        const sep = key.indexOf(':');
        return this.stopNode(key.slice(0, sep), key.slice(sep + 1));
      })
    );
  }

  async runNode(
    doc: WorkflowDocument,
    nodeId: string,
    options: RunNodeOptions = {}
  ): Promise<NodeRuntimeState> {
    const node = doc.nodes.find((n) => n.id === nodeId);
    if (!node) {
      throw new Error(`Node not found: ${nodeId}`);
    }

    if (node.kind === 'root') {
      const rootState: NodeRuntimeState = {
        workflowId: doc.id,
        nodeId: node.id,
        status: 'success',
        output: '',
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        exitCode: 0,
      };
      this.emitState(rootState);
      return rootState;
    }

    const installedTools = await this.registry.listTools();
    const toolsById = new Map<string, ToolManifest>(
      installedTools.map((t) => [t.manifest.id, t.manifest])
    );

    const manifest = node.toolId ? toolsById.get(node.toolId) : undefined;
    if (!manifest) {
      const missingState: NodeRuntimeState = {
        workflowId: doc.id,
        nodeId: node.id,
        status: 'failed',
        output: '',
        error: `Tool "${node.toolId}" is not installed.`,
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        exitCode: 1,
      };
      this.emitState(missingState);
      return missingState;
    }

    // Stop any previous active run on this node
    await this.stopNode(doc.id, node.id);

    const rawMergedParams: Record<string, unknown> = {
      ...node.params,
      ...(options.paramOverrides || {}),
    };

    const effectiveDoc: WorkflowDocument = {
      ...doc,
      nodes: doc.nodes.map((n) =>
        n.id === node.id
          ? { ...n, params: rawMergedParams, resolvedContext: undefined }
          : n
      ),
    };

    const liveStates = this.getWorkflowStates(doc.id);
    delete liveStates[node.id];
    const context = resolveNodeContext(effectiveDoc, node.id, toolsById, true, liveStates);
    const parentState = node.parentId ? this.getNodeState(doc.id, node.parentId) : undefined;
    const parentScope = {
      output: parentState?.output || '',
      outputFile: parentState?.outputFile || '',
    };
    const nodeScope = {
      id: node.id,
      title: node.title,
    };

    const mergedParams: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawMergedParams)) {
      mergedParams[k] =
        typeof v === 'string'
          ? renderTemplate(v, {
              params: {},
              context,
              parent: parentScope,
              node: nodeScope,
            })
          : v;
    }

    const runDir = path.join(getRunsDir(), doc.id);
    ensureDir(runDir);
    const outputFile = path.join(runDir, `${node.id}.out`);
    const contextFile = path.join(runDir, `${node.id}.context.json`);
    fs.writeFileSync(outputFile, '', 'utf-8');
    fs.rmSync(contextFile, { force: true });

    const command = renderTemplate(manifest.command, {
      params: mergedParams,
      context,
      parent: parentScope,
      node: nodeScope,
    });

    const cwd = context.cwd && fs.existsSync(context.cwd) ? context.cwd : process.cwd();

    return this.executeNodeCommand({
      doc,
      node,
      manifest,
      command,
      cwd,
      outputFile,
      contextFile,
      mergedParams,
      baseContext: context,
      parentOutputFile: parentState?.outputFile || '',
      initialOutput: '',
    });
  }

  async assertCanFollowUp(
    doc: WorkflowDocument,
    nodeId: string
  ): Promise<{
    node: WorkflowDocument['nodes'][number];
    manifest: ToolManifest;
    toolsById: Map<string, ToolManifest>;
    context: Record<string, string>;
  }> {
    const node = doc.nodes.find((n) => n.id === nodeId);
    if (!node) {
      throw new Error(`Node not found: ${nodeId}`);
    }
    if (node.kind !== 'tool' || !node.toolId) {
      throw new Error('Only tool nodes support follow-up input');
    }

    const installedTools = await this.registry.listTools();
    const toolsById = new Map<string, ToolManifest>(
      installedTools.map((t) => [t.manifest.id, t.manifest])
    );
    const manifest = toolsById.get(node.toolId);
    if (!manifest) {
      throw new Error(`Tool "${node.toolId}" is not installed.`);
    }
    if (!manifest.followUp?.command) {
      throw new Error(`Tool "${manifest.id}" does not support follow-up input.`);
    }

    const liveStates = this.getWorkflowStates(doc.id);
    const context = resolveNodeContext(doc, node.id, toolsById, true, liveStates);

    const requiredKeys = manifest.followUp.requiresContext || [];
    const missing = requiredKeys.filter((k) => !context[k]);
    if (missing.length > 0) {
      throw new Error(`Missing required context for follow-up: ${missing.join(', ')}`);
    }

    return { node, manifest, toolsById, context };
  }

  async followUpNode(
    doc: WorkflowDocument,
    nodeId: string,
    rawInput: string
  ): Promise<NodeRuntimeState> {
    const input = rawInput.trim();
    if (!input) {
      throw new Error('Follow-up input cannot be empty.');
    }

    const { node, manifest, context } = await this.assertCanFollowUp(doc, nodeId);

    const prevState = this.getNodeState(doc.id, node.id);
    if (prevState?.status === 'running') {
      throw new Error('Node is currently running.');
    }

    const parentState = node.parentId ? this.getNodeState(doc.id, node.parentId) : undefined;
    const parentScope = {
      output: parentState?.output || '',
      outputFile: parentState?.outputFile || '',
    };
    const nodeScope = {
      id: node.id,
      title: node.title,
    };

    const mergedParams: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node.params)) {
      mergedParams[k] =
        typeof v === 'string'
          ? renderTemplate(v, {
              params: {},
              context,
              parent: parentScope,
              node: nodeScope,
            })
          : v;
    }

    const runDir = path.join(getRunsDir(), doc.id);
    ensureDir(runDir);
    const outputFile = path.join(runDir, `${node.id}.out`);
    const contextFile = path.join(runDir, `${node.id}.context.json`);
    fs.writeFileSync(outputFile, '', 'utf-8');
    fs.rmSync(contextFile, { force: true });

    const command = renderTemplate(manifest.followUp!.command, {
      params: mergedParams,
      context,
      parent: parentScope,
      node: nodeScope,
      input,
    });

    const cwd = context.cwd && fs.existsSync(context.cwd) ? context.cwd : process.cwd();
    const prevOutput = prevState?.output || '';
    const turnMarker = `${prevOutput ? (prevOutput.endsWith('\n') ? '\n' : '\n\n') : ''}› ${input}\n\n`;
    const initialOutput = (prevOutput + turnMarker).slice(-MAX_OUTPUT_CHARS);

    this.emitLog({
      workflowId: doc.id,
      nodeId: node.id,
      stream: 'system',
      chunk: turnMarker,
      timestamp: new Date().toISOString(),
    });

    const previousResolvedContext = {
      ...(node.resolvedContext || {}),
      ...(prevState?.resolvedContext || {}),
    };

    return this.executeNodeCommand({
      doc,
      node,
      manifest,
      command,
      cwd,
      outputFile,
      contextFile,
      mergedParams,
      baseContext: context,
      parentOutputFile: parentState?.outputFile || '',
      initialOutput,
      previousResolvedContext:
        Object.keys(previousResolvedContext).length > 0 ? previousResolvedContext : undefined,
      inputEnv: input,
      isFollowUp: true,
    });
  }

  private executeNodeCommand(opts: {
    doc: WorkflowDocument;
    node: WorkflowDocument['nodes'][number];
    manifest: ToolManifest;
    command: string;
    cwd: string;
    outputFile: string;
    contextFile: string;
    mergedParams: Record<string, unknown>;
    baseContext: Record<string, string>;
    parentOutputFile: string;
    initialOutput: string;
    previousResolvedContext?: Record<string, string>;
    inputEnv?: string;
    isFollowUp?: boolean;
  }): Promise<NodeRuntimeState> {
    const {
      doc,
      node,
      manifest,
      command,
      cwd,
      outputFile,
      contextFile,
      mergedParams,
      baseContext,
      parentOutputFile,
      initialOutput,
      previousResolvedContext,
      inputEnv,
      isFollowUp,
    } = opts;

    const shell = process.env.SHELL || '/bin/zsh';
    const awaitInputCodes = new Set(manifest.awaitInputExitCodes || []);

    const state: NodeRuntimeState = {
      workflowId: doc.id,
      nodeId: node.id,
      status: 'running',
      command,
      cwd,
      startedAt: new Date().toISOString(),
      output: initialOutput,
      outputFile,
      ...(previousResolvedContext ? { resolvedContext: { ...previousResolvedContext } } : {}),
    };
    this.emitState({ ...state });

    return new Promise<NodeRuntimeState>((resolve) => {
      const child = spawn(shell, ['-lc', command], {
        cwd,
        env: {
          ...process.env,
          TMIND_WORKFLOW_ID: doc.id,
          TMIND_NODE_ID: node.id,
          TMIND_PARENT_OUTPUT_FILE: parentOutputFile,
          TMIND_CONTEXT_FILE: contextFile,
          ...(inputEnv !== undefined ? { TMIND_INPUT: inputEnv } : {}),
        },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const key = stateKey(doc.id, node.id);
      this.children.set(key, child);
      state.pid = child.pid;
      this.emitState({ ...state });

      let settled = false;
      let readyTimer: NodeJS.Timeout | undefined;
      let stdoutText = '';
      const MAX_STDOUT_CHARS = 512_000;
      const readyRegex =
        !isFollowUp && manifest.readyPattern ? new RegExp(manifest.readyPattern, 'i') : null;

      const applyRuntimeProvides = () => {
        const fileContext = readContextFile(contextFile);
        const resolved = extractRuntimeProvides(
          manifest,
          node,
          mergedParams,
          baseContext,
          stdoutText,
          fileContext
        );
        const merged = {
          ...(previousResolvedContext || {}),
          ...resolved,
        };
        if (Object.keys(merged).length > 0) {
          state.resolvedContext = merged;
        }
      };

      const settle = (finalState: NodeRuntimeState) => {
        if (settled) return;
        settled = true;
        if (readyTimer) clearTimeout(readyTimer);
        resolve(finalState);
      };

      const markDaemonReady = () => {
        if (state.status !== 'running') return;
        applyRuntimeProvides();
        state.status = 'ready';
        this.emitState({ ...state });
        settle({ ...state });
      };

      if (!isFollowUp && manifest.mode === 'daemon') {
        const delay = manifest.readyTimeoutMs ?? 1500;
        readyTimer = setTimeout(() => {
          if (this.children.get(key) === child && state.status === 'running') {
            markDaemonReady();
          }
        }, delay);
      }

      const appendOutput = (stream: 'stdout' | 'stderr', buf: Buffer) => {
        const chunk = buf.toString('utf-8');
        if (stream === 'stdout') {
          fs.appendFileSync(outputFile, chunk, 'utf-8');
          stdoutText = (stdoutText + chunk).slice(-MAX_STDOUT_CHARS);
        }
        state.output = (state.output + chunk).slice(-MAX_OUTPUT_CHARS);
        this.emitLog({
          workflowId: doc.id,
          nodeId: node.id,
          stream,
          chunk,
          timestamp: new Date().toISOString(),
        });
        this.emitState({ ...state });

        if (!isFollowUp && manifest.mode === 'daemon' && readyRegex && readyRegex.test(chunk)) {
          markDaemonReady();
        }
      };

      child.stdout?.on('data', (buf: Buffer) => appendOutput('stdout', buf));
      child.stderr?.on('data', (buf: Buffer) => appendOutput('stderr', buf));

      child.on('error', (err) => {
        if (this.children.get(key) === child) {
          this.children.delete(key);
        }
        state.status = 'failed';
        state.error = err.message;
        state.endedAt = new Date().toISOString();
        state.exitCode = 1;
        this.emitState({ ...state });
        settle({ ...state });
      });

      child.on('close', (code) => {
        if (this.children.get(key) === child) {
          this.children.delete(key);
        }
        state.endedAt = new Date().toISOString();
        state.exitCode = code;

        if (state.status !== 'stopped') {
          if (code === 0) {
            state.status = 'success';
            applyRuntimeProvides();
          } else if (code !== null && awaitInputCodes.has(code)) {
            state.status = 'waiting';
            applyRuntimeProvides();
          } else {
            state.status = 'failed';
          }
        }
        this.emitState({ ...state });
        settle({ ...state });
      });
    });
  }

  async runWorkflow(
    doc: WorkflowDocument,
    options: RunWorkflowOptions = {}
  ): Promise<RunWorkflowResult> {
    const startId = options.fromNodeId || 'root';
    let allOk = true;

    const runSubtree = async (parentId: string): Promise<void> => {
      const children = doc.nodes.filter((n) => n.parentId === parentId);
      if (children.length === 0) {
        return;
      }

      // Sibling nodes execute in parallel
      await Promise.all(
        children.map(async (child) => {
          const outcome = await this.runNode(doc, child.id, {
            paramOverrides: options.paramOverridesByNode?.[child.id],
          });
          const canContinue = outcome.status === 'success' || outcome.status === 'ready';
          if (!canContinue) {
            allOk = false;
            return;
          }
          await runSubtree(child.id);
        })
      );
    };

    const startNode = doc.nodes.find((n) => n.id === startId);
    if (!startNode) {
      throw new Error(`Start node not found: ${startId}`);
    }

    if (startNode.kind === 'tool') {
      const outcome = await this.runNode(doc, startNode.id, {
        paramOverrides: options.paramOverridesByNode?.[startNode.id],
      });
      if (outcome.status === 'success' || outcome.status === 'ready') {
        await runSubtree(startNode.id);
      } else {
        allOk = false;
      }
    } else {
      await runSubtree(startNode.id);
    }

    if (!options.keepDaemons) {
      await this.stopWorkflow(doc.id);
    }

    const result: RunWorkflowResult = {
      workflowId: doc.id,
      ok: allOk,
      states: this.getWorkflowStates(doc.id),
    };
    this.emit('workflow:done', result);
    return result;
  }
}
