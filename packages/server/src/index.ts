import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serve } from '@hono/node-server';
import { WebSocketServer, WebSocket } from 'ws';
import {
  ExecutionEngine,
  TemplateStore,
  ToolRegistry,
  WorkflowStore,
  collectSubtreeIds,
  createId,
  hasDynamicTemplatePlaceholder,
  parseOutputJson,
  renderTemplate,
  resolveNodeContext,
  type NodeLogEvent,
  type NodeRuntimeState,
  type TemplateOutputScope,
  type ToolManifest,
  type WorkflowNode,
} from '@tmind/core';
import { listSubdirectories, pickNativeDirectory } from './system.js';

export interface StartServerOptions {
  port?: number;
  host?: string;
  webDistDir?: string;
  workspaceCwd?: string;
}

export interface RunningServer {
  url: string;
  port: number;
  close: () => Promise<void>;
  engine: ExecutionEngine;
  registry: ToolRegistry;
  store: WorkflowStore;
  templates: TemplateStore;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

function shallowRecordEqual(
  a?: Record<string, string>,
  b?: Record<string, string>
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => a[k] === b[k]);
}

function computeNodeTitle(
  manifest: ToolManifest,
  params: Record<string, unknown>,
  context: Record<string, string>,
  explicitTitle?: string,
  output?: TemplateOutputScope
): string {
  if (explicitTitle?.trim()) {
    return explicitTitle.trim();
  }
  if (manifest.titleTemplate) {
    const rendered = renderTemplate(manifest.titleTemplate, {
      params,
      context,
      parent: { output: '', outputFile: '' },
      node: { id: '', title: manifest.name },
      output,
    })
      .replace(/\s+/g, ' ')
      .trim();
    if (rendered) {
      const maxLen = manifest.titleTemplate.includes('basename:') ? 120 : 42;
      return rendered.length > maxLen ? `${rendered.slice(0, maxLen)}…` : rendered;
    }
  }
  return manifest.name;
}

export async function startServer(options: StartServerOptions = {}): Promise<RunningServer> {
  const host = options.host || '127.0.0.1';
  const port = options.port ?? 3456;
  const registry = new ToolRegistry(options.workspaceCwd || process.cwd());
  const store = new WorkflowStore();
  const templates = new TemplateStore();
  const engine = new ExecutionEngine(registry);

  const app = new Hono();
  app.use('/api/*', cors());

  const sockets = new Set<WebSocket>();
  const broadcast = (message: unknown) => {
    const raw = JSON.stringify(message);
    for (const ws of sockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(raw);
      }
    }
  };

  const persistNodeRuntimeContext = async (state: NodeRuntimeState): Promise<void> => {
    if (
      state.status !== 'success' &&
      state.status !== 'ready' &&
      state.status !== 'waiting'
    ) {
      return;
    }
    const resolved = state.resolvedContext;
    if (!resolved || Object.keys(resolved).length === 0) {
      return;
    }

    const doc = store.load(state.workflowId);
    if (!doc) return;
    const target = doc.nodes.find((n) => n.id === state.nodeId);
    if (!target || target.kind !== 'tool' || !target.toolId) return;

    const allTools = await registry.listTools();
    const toolsById = new Map(allTools.map((t) => [t.manifest.id, t.manifest]));
    const manifest = toolsById.get(target.toolId);

    const contextChanged = !shallowRecordEqual(target.resolvedContext, resolved);
    let nextTitle = target.title;

    if (manifest?.titleTemplate && hasDynamicTemplatePlaceholder(manifest.titleTemplate)) {
      const parentContext = target.parentId
        ? resolveNodeContext(doc, target.parentId, toolsById, true, engine.getWorkflowStates(doc.id))
        : {};
      let outputScope: TemplateOutputScope | undefined;
      if (state.outputFile && fs.existsSync(state.outputFile)) {
        try {
          const rawStdout = fs.readFileSync(state.outputFile, 'utf-8');
          outputScope = { raw: rawStdout, json: parseOutputJson(rawStdout) };
        } catch {
          // ignore output file read error
        }
      }
      const computed = computeNodeTitle(
        manifest,
        target.params,
        { ...parentContext, ...resolved },
        undefined,
        outputScope
      );
      if (computed) {
        nextTitle = computed;
      }
    }

    const titleChanged = nextTitle !== target.title;
    if (!contextChanged && !titleChanged) {
      return;
    }

    const updatedNodes = doc.nodes.map((n) =>
      n.id === target.id
        ? { ...n, title: nextTitle, resolvedContext: { ...resolved } }
        : n
    );
    const saved = store.save({ ...doc, nodes: updatedNodes });
    broadcast({ type: 'workflow:updated', payload: { workflowId: saved.id } });
  };

  engine.on('node:state', (state: NodeRuntimeState) => {
    broadcast({ type: 'node:state', payload: state });
    void persistNodeRuntimeContext(state).catch(() => {});
  });

  engine.on('node:log', (log: NodeLogEvent) => {
    broadcast({ type: 'node:log', payload: log });
  });

  // Health
  app.get('/api/health', (c) => c.json({ ok: true }));

  // Tools API
  app.get('/api/tools', async (c) => {
    const check = c.req.query('check') === '1' || c.req.query('check') === 'true';
    const tools = await registry.listTools({ checkAvailability: check });
    return c.json({ tools });
  });

  app.post('/api/tools/install', async (c) => {
    try {
      const body = (await c.req.json()) as { path?: string; manifest?: unknown };
      let installed;
      if (body.path) {
        installed = await registry.installFromPath(body.path);
      } else if (body.manifest) {
        installed = [registry.installManifest(body.manifest)];
      } else {
        return c.json({ error: 'Provide either "path" or "manifest"' }, 400);
      }
      broadcast({ type: 'tools:updated' });
      return c.json({ installed });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        400
      );
    }
  });

  app.post('/api/tools/:id/install-cli', async (c) => {
    const id = c.req.param('id');
    const tool = await registry.getTool(id);
    if (!tool) {
      return c.json({ error: `Tool not found: ${id}` }, 404);
    }
    const result = await registry.installToolCli(tool.manifest);
    broadcast({ type: 'tools:updated' });
    return c.json(result, result.ok ? 200 : 500);
  });

  app.delete('/api/tools/:id', (c) => {
    const id = c.req.param('id');
    const removed = registry.removeTool(id);
    if (!removed) {
      return c.json({ error: `Tool not found in global registry: ${id}` }, 404);
    }
    broadcast({ type: 'tools:updated' });
    return c.json({ ok: true });
  });

  // Workflows API
  app.get('/api/workflows', (c) => {
    let workflows = store.list();
    if (workflows.length === 0) {
      const initial = store.create('工作流');
      workflows = [initial];
    }
    return c.json({ workflows });
  });

  app.post('/api/workflows', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { name?: string };
    const workflow = store.create(body.name?.trim() || '新工作流');
    return c.json({ workflow }, 201);
  });

  app.get('/api/workflows/:id', (c) => {
    const id = c.req.param('id');
    const workflow = store.load(id);
    if (!workflow) {
      return c.json({ error: `Workflow not found: ${id}` }, 404);
    }
    return c.json({
      workflow,
      states: engine.getWorkflowStates(workflow.id),
    });
  });

  app.put('/api/workflows/:id', async (c) => {
    const id = c.req.param('id');
    const existing = store.load(id);
    if (!existing) {
      return c.json({ error: `Workflow not found: ${id}` }, 404);
    }
    const body = (await c.req.json()) as { name?: string; nodes?: WorkflowNode[] };
    const nextNodes = Array.isArray(body.nodes) ? body.nodes : existing.nodes;
    const nextName = body.name?.trim() || existing.name;
    const syncedNodes = nextNodes.map((n) =>
      n.kind === 'root' ? { ...n, title: nextName } : n
    );
    const saved = store.save({
      ...existing,
      name: nextName,
      nodes: syncedNodes,
    });
    broadcast({ type: 'workflow:updated', payload: { workflowId: saved.id } });
    return c.json({ workflow: saved });
  });

  app.delete('/api/workflows/:id', async (c) => {
    const id = c.req.param('id');
    const existing = store.list().find((w) => w.id === id);
    if (!existing) {
      return c.json({ error: `Workflow not found: ${id}` }, 404);
    }
    await engine.stopWorkflow(id);
    engine.clearWorkflowStates(id);
    const removed = store.delete(id);
    if (!removed) {
      return c.json({ error: `Workflow not found: ${id}` }, 404);
    }
    broadcast({ type: 'workflows:updated', payload: { deletedId: id } });
    return c.json({ ok: true });
  });

  app.post('/api/workflows/:id/save-as', async (c) => {
    const id = c.req.param('id');
    const existing = store.load(id);
    if (!existing) {
      return c.json({ error: `Workflow not found: ${id}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as { name?: string };
    const name = body.name?.trim() || `${existing.name} 副本`;
    const cloned = store.clone(existing, name);
    return c.json({ workflow: cloned }, 201);
  });

  // Templates API
  app.get('/api/templates', (c) => {
    return c.json({ templates: templates.list() });
  });

  app.post('/api/templates', async (c) => {
    const body = (await c.req.json()) as {
      fromWorkflowId: string;
      name?: string;
      clearParams?: boolean;
    };
    const workflow = store.load(body.fromWorkflowId);
    if (!workflow) {
      return c.json({ error: `Workflow not found: ${body.fromWorkflowId}` }, 404);
    }
    const name = body.name?.trim() || workflow.name;
    const template = templates.saveFromWorkflow(workflow, name, {
      clearParams: Boolean(body.clearParams),
    });
    return c.json({ template }, 201);
  });

  app.post('/api/templates/:id/use', async (c) => {
    const id = c.req.param('id');
    const body = (await c.req.json().catch(() => ({}))) as { name?: string };
    try {
      const workflow = templates.instantiate(id, body.name, store);
      return c.json({ workflow }, 201);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        404
      );
    }
  });

  app.delete('/api/templates/:id', (c) => {
    const id = c.req.param('id');
    const removed = templates.delete(id);
    if (!removed) {
      return c.json({ error: `Template not found: ${id}` }, 404);
    }
    return c.json({ ok: true });
  });

  // Nodes API
  app.post('/api/workflows/:id/nodes', async (c) => {
    const workflowId = c.req.param('id');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }

    const body = (await c.req.json()) as {
      parentId: string;
      toolId: string;
      title?: string;
      params?: Record<string, unknown>;
      autoRun?: boolean;
    };

    const parent = doc.nodes.find((n) => n.id === body.parentId);
    if (!parent) {
      return c.json({ error: `Parent node not found: ${body.parentId}` }, 404);
    }

    const installed = await registry.getTool(body.toolId);
    if (!installed) {
      return c.json({ error: `Tool not installed: ${body.toolId}` }, 404);
    }

    const allTools = await registry.listTools();
    const toolsById = new Map(allTools.map((t) => [t.manifest.id, t.manifest]));
    const parentContext = resolveNodeContext(
      doc,
      parent.id,
      toolsById,
      true,
      engine.getWorkflowStates(doc.id)
    );

    const params = body.params || {};
    const title = computeNodeTitle(installed.manifest, params, parentContext, body.title);
    const newNode: WorkflowNode = {
      id: createId('n'),
      parentId: parent.id,
      kind: 'tool',
      toolId: installed.manifest.id,
      title,
      params,
      createdAt: new Date().toISOString(),
    };

    const saved = store.save({
      ...doc,
      nodes: [...doc.nodes, newNode],
    });

    broadcast({ type: 'workflow:updated', payload: { workflowId: saved.id } });

    // Auto-execute immediately upon node creation by default
    if (body.autoRun !== false) {
      void engine.runNode(saved, newNode.id).catch(() => {});
    }

    return c.json({ workflow: saved, node: newNode }, 201);
  });

  app.patch('/api/workflows/:id/nodes/:nodeId', async (c) => {
    const workflowId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    const target = doc.nodes.find((n) => n.id === nodeId);
    if (!target) {
      return c.json({ error: `Node not found: ${nodeId}` }, 404);
    }

    const body = (await c.req.json()) as {
      title?: string;
      params?: Record<string, unknown>;
      autoRun?: boolean;
    };

    const nextParams = body.params ? { ...target.params, ...body.params } : target.params;
    let nextTitle = body.title?.trim() || target.title;

    if (!body.title && target.kind === 'tool' && target.toolId && body.params) {
      const installed = await registry.getTool(target.toolId);
      if (installed) {
        const allTools = await registry.listTools();
        const toolsById = new Map(allTools.map((t) => [t.manifest.id, t.manifest]));
        const parentContext = target.parentId
          ? resolveNodeContext(doc, target.parentId, toolsById, true)
          : {};
        nextTitle = computeNodeTitle(installed.manifest, nextParams, parentContext);
      }
    }

    const updatedNodes = doc.nodes.map((n) =>
      n.id === nodeId
        ? {
            ...n,
            title: nextTitle,
            params: nextParams,
            ...(body.params ? { resolvedContext: undefined } : {}),
          }
        : n
    );

    const saved = store.save({
      ...doc,
      name: target.kind === 'root' ? nextTitle : doc.name,
      nodes: updatedNodes,
    });

    broadcast({ type: 'workflow:updated', payload: { workflowId: saved.id } });

    if (body.autoRun && target.kind === 'tool') {
      void engine.runNode(saved, nodeId).catch(() => {});
    }

    return c.json({ workflow: saved });
  });

  app.delete('/api/workflows/:id/nodes/:nodeId', async (c) => {
    const workflowId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    if (nodeId === 'root') {
      return c.json({ error: 'Cannot delete root node' }, 400);
    }
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }

    const toRemove = collectSubtreeIds(doc, nodeId);
    await Promise.all(
      Array.from(toRemove).map((id) => engine.stopNode(workflowId, id))
    );

    const saved = store.save({
      ...doc,
      nodes: doc.nodes.filter((n) => !toRemove.has(n.id)),
    });
    broadcast({ type: 'workflow:updated', payload: { workflowId: saved.id } });
    return c.json({ workflow: saved });
  });

  // Execution API
  app.post('/api/workflows/:id/nodes/:nodeId/run', (c) => {
    const workflowId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    void engine.runNode(doc, nodeId).catch(() => {});
    return c.json({ ok: true });
  });

  app.post('/api/workflows/:id/nodes/:nodeId/stop', async (c) => {
    const workflowId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    await engine.stopNode(workflowId, nodeId);
    return c.json({ ok: true });
  });

  app.post('/api/workflows/:id/nodes/:nodeId/follow-up', async (c) => {
    const workflowId = c.req.param('id');
    const nodeId = c.req.param('nodeId');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }

    const body = (await c.req.json().catch(() => ({}))) as { input?: string };
    const input = typeof body.input === 'string' ? body.input.trim() : '';
    if (!input) {
      return c.json({ error: 'Follow-up input is required' }, 400);
    }

    const current = engine.getNodeState(workflowId, nodeId);
    if (current?.status === 'running') {
      return c.json({ error: 'Node is currently running' }, 409);
    }

    try {
      await engine.assertCanFollowUp(doc, nodeId);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        400
      );
    }

    void engine.followUpNode(doc, nodeId, input).catch(() => {});
    return c.json({ ok: true });
  });

  app.post('/api/workflows/:id/run', async (c) => {
    const workflowId = c.req.param('id');
    const doc = store.load(workflowId);
    if (!doc) {
      return c.json({ error: `Workflow not found: ${workflowId}` }, 404);
    }
    const body = (await c.req.json().catch(() => ({}))) as { fromNodeId?: string };
    void engine
      .runWorkflow(doc, { fromNodeId: body.fromNodeId, keepDaemons: true })
      .catch(() => {});
    return c.json({ ok: true });
  });

  app.post('/api/workflows/:id/stop', async (c) => {
    const workflowId = c.req.param('id');
    await engine.stopWorkflow(workflowId);
    return c.json({ ok: true });
  });

  // System utilities (native folder picker & fs browse)
  app.post('/api/system/pick-directory', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { initialPath?: string };
    const result = await pickNativeDirectory(body.initialPath);
    return c.json(result);
  });

  app.get('/api/system/fs-list', (c) => {
    const p = c.req.query('path');
    return c.json(listSubdirectories(p));
  });

  // Static Web UI serving
  const webDistDir = options.webDistDir;
  if (webDistDir && fs.existsSync(webDistDir)) {
    app.get('*', (c) => {
      const reqPath = c.req.path === '/' ? '/index.html' : c.req.path;
      const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
      let target = path.join(webDistDir, safePath);

      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        target = path.join(webDistDir, 'index.html');
      }
      if (!fs.existsSync(target)) {
        return c.text('Not Found', 404);
      }

      const ext = path.extname(target).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const content = fs.readFileSync(target);
      return new Response(content, {
        status: 200,
        headers: { 'Content-Type': contentType },
      });
    });
  }

  return new Promise<RunningServer>((resolve) => {
    const httpServer = serve(
      {
        fetch: app.fetch,
        hostname: host,
        port,
      },
      (info) => {
        const wss = new WebSocketServer({
          server: httpServer as unknown as Server,
          path: '/ws',
        });

        wss.on('connection', (ws) => {
          sockets.add(ws);
          ws.on('close', () => sockets.delete(ws));
        });

        const url = `http://${host}:${info.port}`;
        let closingPromise: Promise<void> | null = null;
        resolve({
          url,
          port: info.port,
          engine,
          registry,
          store,
          templates,
          close: () => {
            if (closingPromise) return closingPromise;
            closingPromise = (async () => {
              await engine.stopAll();
              for (const ws of sockets) {
                ws.terminate();
              }
              sockets.clear();
              for (const client of wss.clients) {
                client.terminate();
              }
              wss.close();
              const rawServer = httpServer as unknown as Server;
              await new Promise<void>((res) => {
                rawServer.close(() => res());
                rawServer.closeIdleConnections?.();
                rawServer.closeAllConnections?.();
              });
            })();
            return closingPromise;
          },
        });
      }
    );
  });
}
