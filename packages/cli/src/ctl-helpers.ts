import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  DEFAULT_SERVER_PORT,
  ensureDir,
  getServerInfoFile,
  getTmindHome,
  type SupervisorActionType,
  type SupervisorEvent,
  type SupervisorStatus,
  type ToolManifest,
  type ToolRun,
} from '@tmind/core';

export interface ServerDiscoveryResult {
  serverUrl: string;
  started: boolean;
  pid?: number;
}

export type ServerHealthProbe =
  | { status: 'healthy'; pid?: number }
  | { status: 'offline'; error?: string }
  | { status: 'occupied'; httpStatus: number; detail?: string };

export function resolveControlServerUrl(explicitUrl?: string): string {
  if (explicitUrl?.trim()) {
    return explicitUrl.trim().replace(/\/+$/, '');
  }
  if (process.env.TMIND_SERVER_URL?.trim()) {
    return process.env.TMIND_SERVER_URL.trim().replace(/\/+$/, '');
  }
  const infoPath = getServerInfoFile();
  if (fs.existsSync(infoPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(infoPath, 'utf-8')) as { url?: string };
      if (parsed?.url?.trim()) {
        return parsed.url.trim().replace(/\/+$/, '');
      }
    } catch {
      // ignore invalid server.json
    }
  }
  return `http://127.0.0.1:${DEFAULT_SERVER_PORT}`;
}

function formatOccupiedServerError(
  serverUrl: string,
  probe: Extract<ServerHealthProbe, { status: 'occupied' }>
): string {
  const detailSuffix = probe.detail ? `（响应：${probe.detail}）` : '';
  return `目标地址 ${serverUrl} 已被其他非 tmind 服务占用或劫持（GET /api/health 返回 HTTP ${probe.httpStatus}）${detailSuffix}。请停止占用该端口的服务，或通过 --server <url> / TMIND_SERVER_URL 指定运行中的 tmind 地址。`;
}

function extractOccupiedDetail(rawText: string, parsed: Record<string, unknown> | null): string | undefined {
  if (parsed) {
    const candidate = parsed.message ?? parsed.error;
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim().slice(0, 140);
    }
  }
  const compact = rawText.replace(/\s+/g, ' ').trim();
  return compact ? compact.slice(0, 140) : undefined;
}

export async function probeServerHealth(
  serverUrl: string,
  timeoutMs = 1500
): Promise<ServerHealthProbe> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${serverUrl.replace(/\/+$/, '')}/api/health`, {
      signal: controller.signal,
    });
    const rawText = await res.text().catch(() => '');
    let parsed: Record<string, unknown> | null = null;
    if (rawText.trim()) {
      try {
        const json = JSON.parse(rawText);
        if (json && typeof json === 'object' && !Array.isArray(json)) {
          parsed = json as Record<string, unknown>;
        }
      } catch {
        // non-JSON response from another service
      }
    }
    const isTmindHealth =
      res.ok &&
      parsed?.ok === true &&
      (parsed.service === undefined || parsed.service === 'tmind');
    if (isTmindHealth) {
      const pid = typeof parsed?.pid === 'number' ? parsed.pid : undefined;
      return pid ? { status: 'healthy', pid } : { status: 'healthy' };
    }
    return {
      status: 'occupied',
      httpStatus: res.status,
      detail: extractOccupiedDetail(rawText, parsed),
    };
  } catch (err) {
    return {
      status: 'offline',
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function isServerHealthy(serverUrl: string, timeoutMs = 1500): Promise<boolean> {
  const probe = await probeServerHealth(serverUrl, timeoutMs);
  return probe.status === 'healthy';
}

function isLocalServerUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    return (
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '::1' ||
      parsed.hostname === '0.0.0.0'
    );
  } catch {
    return false;
  }
}

export async function ensureServerReady(options: {
  explicitUrl?: string;
  autoStart?: boolean;
  cliEntryPath: string;
  startupTimeoutMs?: number;
}): Promise<ServerDiscoveryResult> {
  const candidateUrl = resolveControlServerUrl(options.explicitUrl);
  const initialProbe = await probeServerHealth(candidateUrl);
  if (initialProbe.status === 'healthy') {
    return {
      serverUrl: candidateUrl,
      started: false,
      ...(initialProbe.pid ? { pid: initialProbe.pid } : {}),
    };
  }
  if (initialProbe.status === 'occupied') {
    throw new Error(formatOccupiedServerError(candidateUrl, initialProbe));
  }

  const autoStart = options.autoStart !== false;
  if (!autoStart) {
    throw new Error(
      `tmind 服务未运行（目标地址：${candidateUrl}）。请先运行 "tmind" 启动服务，或移除 --no-auto-start 允许后台自动拉起。`
    );
  }

  if (options.explicitUrl?.trim() && !isLocalServerUrl(options.explicitUrl.trim())) {
    throw new Error(
      `无法连接到指定的远程 tmind 服务：${candidateUrl}`
    );
  }

  let host = '127.0.0.1';
  let port = String(DEFAULT_SERVER_PORT);
  try {
    const parsed = new URL(candidateUrl);
    if (parsed.hostname && isLocalServerUrl(candidateUrl)) {
      host = parsed.hostname;
    }
    if (parsed.port) {
      port = parsed.port;
    }
  } catch {
    // use defaults
  }

  const homeDir = getTmindHome();
  ensureDir(homeDir);
  const logPath = path.join(homeDir, 'server.log');
  const logFd = fs.openSync(logPath, 'a');
  let childPid: number | undefined;
  let childExitCode: number | null = null;
  let childSpawnError: string | null = null;
  let child: ReturnType<typeof spawn> | undefined;
  try {
    child = spawn(
      process.execPath,
      [options.cliEntryPath, '--no-open', '--host', host, '--port', port],
      {
        cwd: process.cwd(),
        env: { ...process.env },
        detached: true,
        stdio: ['ignore', logFd, logFd],
      }
    );
    childPid = child.pid;
    child.once('exit', (code) => {
      childExitCode = code ?? 1;
    });
    child.once('error', (err) => {
      childSpawnError = err.message;
      childExitCode = 1;
    });
    child.unref();
  } finally {
    fs.closeSync(logFd);
  }

  try {
    const deadline = Date.now() + (options.startupTimeoutMs ?? 8000);
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      const latestUrl = resolveControlServerUrl(options.explicitUrl);
      const latestProbe = await probeServerHealth(latestUrl, 1000);
      if (latestProbe.status === 'healthy') {
        return { serverUrl: latestUrl, started: true, pid: latestProbe.pid ?? childPid };
      }
      if (latestProbe.status === 'occupied') {
        throw new Error(formatOccupiedServerError(latestUrl, latestProbe));
      }
      if (latestUrl !== candidateUrl) {
        const candidateProbe = await probeServerHealth(candidateUrl, 1000);
        if (candidateProbe.status === 'healthy') {
          return { serverUrl: candidateUrl, started: true, pid: candidateProbe.pid ?? childPid };
        }
        if (candidateProbe.status === 'occupied') {
          throw new Error(formatOccupiedServerError(candidateUrl, candidateProbe));
        }
      }
      if (childExitCode !== null) {
        const reason = childSpawnError ? `（${childSpawnError}）` : `（exit=${childExitCode}）`;
        throw new Error(
          `后台拉起 tmind 服务失败${reason}（目标：${candidateUrl}）。可查看日志：${logPath}`
        );
      }
    }

    throw new Error(
      `尝试后台拉起 tmind 服务超时（目标：${candidateUrl}）。可查看日志：${logPath}`
    );
  } finally {
    child?.removeAllListeners('exit');
    child?.removeAllListeners('error');
  }
}

export function buildWebRunUrl(
  serverUrl: string,
  workflowId: string,
  runId: string,
  supervisorId?: string
): string {
  const base = serverUrl.replace(/\/+$/, '');
  const params = new URLSearchParams({
    workflow: workflowId,
    run: runId,
  });
  if (supervisorId) {
    params.set('supervisor', supervisorId);
  }
  return `${base}/?${params.toString()}`;
}

export function buildWebToolRunUrl(serverUrl: string, runId: string): string {
  const base = serverUrl.replace(/\/+$/, '');
  const params = new URLSearchParams({
    toolRun: runId,
  });
  return `${base}/?${params.toString()}`;
}

export function detectExternalClientMetadata(): {
  clientLabel?: string;
  externalUrl?: string;
} {
  const env = process.env;
  let clientLabel = env.TMIND_SUPERVISOR_CLIENT?.trim() || undefined;
  if (!clientLabel) {
    if (env.T3_ACP_MCP_NODE || env.T3_ACP_MCP_CALL || env.T3_THREAD_ID || env.T3_CODE) {
      clientLabel = 'T3';
    } else if (env.PI_SESSION_ID || env.PI_CODING_AGENT || env.PI_CLI) {
      clientLabel = 'pi';
    } else if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) {
      clientLabel = 'Claude';
    } else if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX) {
      clientLabel = 'Codex';
    }
  }

  const externalUrl =
    env.TMIND_SUPERVISOR_URL?.trim() ||
    env.T3_THREAD_URL?.trim() ||
    undefined;

  return {
    ...(clientLabel ? { clientLabel } : {}),
    ...(externalUrl ? { externalUrl } : {}),
  };
}

export async function ctlFetchJson<T = unknown>(
  serverUrl: string,
  reqPath: string,
  init?: RequestInit
): Promise<T> {
  const res = await fetch(`${serverUrl.replace(/\/+$/, '')}${reqPath}`, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    ...init,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    if (res.status === 404) {
      const health = await probeServerHealth(serverUrl, 800);
      if (health.status === 'occupied') {
        throw new Error(formatOccupiedServerError(serverUrl, health));
      }
    }
    const msg =
      data && typeof data === 'object' && 'error' in data
        ? String(data.error || res.statusText)
        : `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as T;
}

export interface InspectNodeItem {
  id: string;
  parentId: string | null;
  kind: 'root' | 'tool';
  toolId?: string;
  toolName?: string;
  title: string;
  resolvedTitle?: string;
  mode?: string;
  capabilities?: string[];
  allowSupervisorContinue?: boolean;
  supportsFollowUp?: boolean;
  canFollowUpNow?: boolean;
  supervisorRole?: 'root' | 'scope' | 'context';
  status: string;
  waitingReason?: string;
  handoffInstruction?: string;
  attemptCount?: number;
  stalledAt?: string;
  exitCode?: number | null;
  error?: string;
  cwd?: string;
  externalUrl?: string;
  outputTail?: string;
  treeViewSummary?: {
    filePath: string;
    selectable: boolean;
    stats?: {
      totalLeaves: number;
      enabledLeaves: number;
      passed: number;
      failed: number;
      blocked: number;
      running: number;
      pending: number;
      skipped: number;
    };
    failedItems?: Array<{
      id: string;
      title: string;
      path: string;
      status: string;
      error?: string;
      logSnippet?: string;
      screenshotPath?: string;
      reportPath?: string;
    }>;
  };
}

export interface InspectSnapshot {
  workflow: { id: string; name: string; note?: string };
  run: {
    id: string;
    name: string;
    status: string;
    inputs?: Record<string, unknown>;
    baseContext?: Record<string, string>;
    includedNodeIds?: string[];
    scopeNodeIds?: string[];
    contextNodeIds?: string[];
    supervisor?: {
      id?: string;
      mode?: string;
      clientLabel?: string;
      status: SupervisorStatus;
      interventions: number;
      maxInterventions: number;
      nodeRetries?: Record<string, number>;
      summary?: string;
      config?: {
        goal?: string;
        systemPrompt?: string;
        maxInterventions?: number;
        maxNodeRetries?: number;
        allowShell?: boolean;
        allowToolInvocation?: boolean;
        autoApproveTools?: boolean;
        autoApproveToolIds?: string[];
      };
    } | null;
  };
  nodes: InspectNodeItem[];
}

export interface SupervisorTriggerItem {
  id: string;
  kind: string;
  timestamp: string;
  nodeId?: string;
  nodeTitle?: string;
  summary: string;
  detail?: Record<string, unknown>;
}

export interface SupervisorWaitResult {
  outcome: 'action_needed' | 'settled_healthy' | 'stopped' | 'timeout';
  active: boolean;
  serverUrl: string;
  webUrl: string;
  workflowId: string;
  runId: string;
  supervisorId?: string;
  triggers: SupervisorTriggerItem[];
  snapshot?: InspectSnapshot;
  logsByNode?: Record<string, string>;
}

function getScopedToolNodes(snapshot: InspectSnapshot): InspectNodeItem[] {
  const allTools = (snapshot.nodes || []).filter((n) => n.kind === 'tool');
  const rawScope =
    Array.isArray(snapshot.run?.scopeNodeIds) && snapshot.run.scopeNodeIds.length > 0
      ? snapshot.run.scopeNodeIds
      : Array.isArray(snapshot.run?.includedNodeIds) && snapshot.run.includedNodeIds.length > 0
        ? snapshot.run.includedNodeIds
        : null;
  if (!rawScope) return allTools;
  const scopeSet = new Set(rawScope);
  return allTools.filter((n) => scopeSet.has(n.id));
}

function getUpstreamContextNodes(snapshot: InspectSnapshot): InspectNodeItem[] {
  const scopedIds = new Set(getScopedToolNodes(snapshot).map((n) => n.id));
  const rawContext =
    Array.isArray(snapshot.run?.contextNodeIds) && snapshot.run.contextNodeIds.length > 0
      ? snapshot.run.contextNodeIds
      : null;
  if (rawContext) {
    const ctxSet = new Set(rawContext);
    return (snapshot.nodes || []).filter((n) => n.kind === 'tool' && ctxSet.has(n.id) && !scopedIds.has(n.id));
  }
  return (snapshot.nodes || []).filter(
    (n) => n.kind === 'tool' && n.supervisorRole === 'context' && !scopedIds.has(n.id)
  );
}

function isPipelineHealthyAndDone(snapshot: InspectSnapshot): boolean {
  const scoped = getScopedToolNodes(snapshot);
  if (scoped.length === 0) return true;
  for (const node of scoped) {
    if (node.status !== 'success' && node.status !== 'ready') {
      return false;
    }
    const stats = node.treeViewSummary?.stats;
    if (stats && (stats.failed > 0 || stats.blocked > 0)) {
      return false;
    }
  }
  return true;
}

export async function waitForSupervisorEvent(options: {
  serverUrl: string;
  workflowId: string;
  runId: string;
  supervisorId?: string;
  timeoutSeconds?: number;
  pollWaitMs?: number;
  logTailLines?: number;
}): Promise<SupervisorWaitResult> {
  const { serverUrl, workflowId, runId, supervisorId } = options;
  const timeoutMs = Math.max(1, (options.timeoutSeconds ?? 180) * 1000);
  const pollSliceMs = Math.max(200, Math.min(25_000, options.pollWaitMs ?? 25_000));
  const logTailLines = Math.max(20, Math.min(500, options.logTailLines ?? 120));
  const runBase = `/api/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}`;
  const supQuery = supervisorId ? `supervisorId=${encodeURIComponent(supervisorId)}` : '';
  const withSup = (p: string) =>
    supQuery ? `${p}${p.includes('?') ? '&' : '?'}${supQuery}` : p;
  const webUrl = buildWebRunUrl(serverUrl, workflowId, runId, supervisorId);

  const deadline = Date.now() + timeoutMs;

  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const snapshot = await ctlFetchJson<InspectSnapshot>(
        serverUrl,
        withSup(`${runBase}/inspect`)
      ).catch(() => undefined);
      return {
        outcome: 'timeout',
        active: true,
        serverUrl,
        webUrl,
        workflowId,
        runId,
        ...(supervisorId ? { supervisorId } : {}),
        triggers: [],
        ...(snapshot ? { snapshot } : {}),
      };
    }

    const waitMs = Math.max(200, Math.min(pollSliceMs, remaining));
    const pollRes = await ctlFetchJson<{
      active: boolean;
      triggers: SupervisorTriggerItem[];
    }>(serverUrl, withSup(`${runBase}/supervisor/next-trigger?waitMs=${Math.floor(waitMs)}`));

    if (!pollRes.active) {
      const snapshot = await ctlFetchJson<InspectSnapshot>(
        serverUrl,
        withSup(`${runBase}/inspect`)
      ).catch(() => undefined);
      return {
        outcome: 'stopped',
        active: false,
        serverUrl,
        webUrl,
        workflowId,
        runId,
        ...(supervisorId ? { supervisorId } : {}),
        triggers: [],
        ...(snapshot ? { snapshot } : {}),
      };
    }

    const triggers = Array.isArray(pollRes.triggers) ? pollRes.triggers : [];
    if (triggers.length === 0) {
      continue;
    }

    const snapshot = await ctlFetchJson<InspectSnapshot>(
      serverUrl,
      withSup(`${runBase}/inspect`)
    );
    const scopedNodes = getScopedToolNodes(snapshot);
    const hasUserGuidance = triggers.some((t) => t.kind === 'user_guidance');
    const isOnlyRunSettled = triggers.every((t) => t.kind === 'run:settled');
    const hasRunningNodes = scopedNodes.some((n) => n.status === 'running');
    const hasActionableProblems = scopedNodes.some(
      (n) =>
        n.status === 'failed' ||
        n.status === 'waiting' ||
        Boolean(n.stalledAt) ||
        (n.treeViewSummary?.failedItems?.length || 0) > 0
    );

    // Filter noisy intermediate run:settled events while sibling nodes are still healthy and running
    if (isOnlyRunSettled && hasRunningNodes && !hasActionableProblems && !hasUserGuidance) {
      continue;
    }

    if (isPipelineHealthyAndDone(snapshot) && !hasUserGuidance) {
      return {
        outcome: 'settled_healthy',
        active: true,
        serverUrl,
        webUrl,
        workflowId,
        runId,
        ...(supervisorId ? { supervisorId } : {}),
        triggers,
        snapshot,
      };
    }

    // Collect relevant logs for affected nodes so the external agent has complete evidence in one turn
    const targetLogIds = new Set<string>();
    const scopedIdSet = new Set(scopedNodes.map((n) => n.id));
    for (const t of triggers) {
      if (t.nodeId && (scopedIdSet.size === 0 || scopedIdSet.has(t.nodeId))) {
        targetLogIds.add(t.nodeId);
      }
    }
    for (const n of scopedNodes) {
      if (
        n.status === 'failed' ||
        n.status === 'waiting' ||
        Boolean(n.stalledAt) ||
        (n.treeViewSummary?.failedItems?.length || 0) > 0 ||
        (n.mode === 'daemon' && targetLogIds.size > 0)
      ) {
        targetLogIds.add(n.id);
      }
    }

    const logsByNode: Record<string, string> = {};
    await Promise.all(
      Array.from(targetLogIds).map(async (nid) => {
        try {
          const data = await ctlFetchJson<{ logs?: string }>(
            serverUrl,
            `${runBase}/nodes/${encodeURIComponent(nid)}/logs?tail=${logTailLines}`
          );
          if (data?.logs) {
            logsByNode[nid] = data.logs;
          }
        } catch {
          // ignore individual log fetch errors
        }
      })
    );

    return {
      outcome: 'action_needed',
      active: true,
      serverUrl,
      webUrl,
      workflowId,
      runId,
      ...(supervisorId ? { supervisorId } : {}),
      triggers,
      snapshot,
      logsByNode,
    };
  }
}

function formatNodeLine(n: InspectNodeItem): string {
  const parts = [
    `- \`${n.id}\` (${n.resolvedTitle || n.title})`,
    `tool=${n.toolId || 'unknown'}`,
    `status=**${n.status}${n.waitingReason ? `(${n.waitingReason})` : ''}**`,
    n.mode && n.mode !== 'oneshot' ? `mode=${n.mode}` : null,
    n.attemptCount ? `attempts=${n.attemptCount}` : null,
    n.stalledAt ? `STALLED` : null,
    n.exitCode !== undefined && n.exitCode !== null && n.exitCode !== 0
      ? `exit=${n.exitCode}`
      : null,
    n.supportsFollowUp ? `followUp=${n.canFollowUpNow ? 'READY' : 'unavailable'}` : null,
    n.waitingReason === 'supervisor' ? 'SUPERVISOR_HANDOFF' : null,
    n.allowSupervisorContinue === false ? 'HUMAN_GATE_ONLY' : null,
    n.capabilities?.length ? `caps=[${n.capabilities.join(',')}]` : null,
    n.cwd ? `cwd=${n.cwd}` : null,
    n.error ? `error="${n.error}"` : null,
  ].filter(Boolean);

  let line = parts.join(' | ');
  if (n.treeViewSummary?.stats) {
    const s = n.treeViewSummary.stats;
    line += `\n  treeView(${n.treeViewSummary.selectable ? 'selectable' : 'readonly'}): passed=${s.passed} failed=${s.failed} blocked=${s.blocked} running=${s.running} pending=${s.pending}`;
    for (const item of (n.treeViewSummary.failedItems || []).slice(0, 12)) {
      line += `\n    * [${item.status}] id=\`${item.id}\` "${item.path}"${item.error ? ` — ${item.error.slice(0, 260)}` : ''}${item.screenshotPath ? ` screenshot=${item.screenshotPath}` : ''}${item.reportPath ? ` report=${item.reportPath}` : ''}`;
    }
  }
  return line;
}

export function formatWaitResultMarkdown(result: SupervisorWaitResult): string {
  const lines: string[] = [];
  const wfName = result.snapshot?.workflow?.name || result.workflowId;
  const runName = result.snapshot?.run?.name || result.runId;
  const runStatus = result.snapshot?.run?.status || 'unknown';
  const sup = result.snapshot?.run?.supervisor;
  const goal = sup?.config?.goal;

  lines.push(`## Supervisor Wait Result: \`${result.outcome}\``);
  lines.push(`- Workflow: ${wfName} (\`${result.workflowId}\`)`);
  lines.push(`- Run: ${runName} (\`${result.runId}\`, status=\`${runStatus}\`)`);
  if (result.supervisorId || sup?.id) {
    const budget = sup
      ? ` · interventions=${sup.interventions}/${sup.maxInterventions} · maxNodeRetries=${sup.config?.maxNodeRetries ?? 3}`
      : '';
    lines.push(`- Supervisor: \`${result.supervisorId || sup?.id}\` (active=${result.active}${budget})`);
  }
  if (result.snapshot?.run?.baseContext?.cwd) {
    lines.push(`- Working Directory: \`${result.snapshot.run.baseContext.cwd}\``);
  }
  if (goal) {
    lines.push(`- Goal: ${goal}`);
  }
  lines.push(`- Web UI: ${result.webUrl}`);

  const workflowNote = result.snapshot?.workflow?.note?.trim();
  const systemPrompt = sup?.config?.systemPrompt?.trim();
  if (systemPrompt) {
    lines.push('');
    lines.push('### Supervisor System Prompt');
    lines.push(systemPrompt);
  }
  if (workflowNote) {
    lines.push('');
    lines.push('### Workflow Note');
    lines.push(workflowNote);
  }

  if (result.triggers.length > 0) {
    lines.push('');
    lines.push('### Triggers');
    for (const t of result.triggers) {
      lines.push(`- [${t.kind}]${t.nodeId ? ` (\`${t.nodeId}\`)` : ''} ${t.summary}`);
      if (t.detail && typeof t.detail === 'object') {
        const outputTail = typeof t.detail.outputTail === 'string' ? t.detail.outputTail.trim() : '';
        if (outputTail) {
          lines.push('  ```');
          lines.push(`  ${outputTail.slice(-1500).replace(/\n/g, '\n  ')}`);
          lines.push('  ```');
        }
      }
    }
  }

  if (result.snapshot) {
    const scoped = getScopedToolNodes(result.snapshot);
    const pendingHandoffs = scoped.filter(
      (n) => n.status === 'waiting' && n.waitingReason === 'supervisor'
    );
    if (pendingHandoffs.length > 0) {
      lines.push('');
      lines.push('### Supervisor Handoff Instructions (Execute before continuing node)');
      for (const n of pendingHandoffs) {
        const meta = [
          `nodeId=\`${n.id}\``,
          n.cwd ? `cwd=\`${n.cwd}\`` : null,
        ]
          .filter(Boolean)
          .join(' · ');
        lines.push(`#### ${n.resolvedTitle || n.title} (${meta})`);
        lines.push('```markdown');
        lines.push((n.handoffInstruction || n.outputTail || '').trim() || '(no instruction text)');
        lines.push('```');
      }
    }

    lines.push('');
    lines.push('### Scoped Nodes');
    if (scoped.length === 0) {
      lines.push('- (none)');
    } else {
      for (const n of scoped) {
        lines.push(formatNodeLine(n));
      }
    }

    const upstream = getUpstreamContextNodes(result.snapshot);
    if (upstream.length > 0) {
      lines.push('');
      lines.push('### Upstream Context Nodes (available for diagnosis / follow-up)');
      for (const n of upstream) {
        lines.push(formatNodeLine(n));
      }
    }
  }

  if (result.logsByNode && Object.keys(result.logsByNode).length > 0) {
    lines.push('');
    lines.push('### Relevant Node Logs');
    for (const [nid, logText] of Object.entries(result.logsByNode)) {
      lines.push(`#### Node \`${nid}\``);
      lines.push('```');
      lines.push(logText.slice(-4000));
      lines.push('```');
    }
  }

  return lines.join('\n');
}

export function buildSupervisorReportPayload(opts: {
  supervisorId?: string;
  status?: string;
  summary?: string;
  detail?: string;
  kind?: string;
  action?: string;
  nodeId?: string;
  nodeTitle?: string;
  ok?: string;
  incrementInterventions?: boolean;
  incrementNodeRetry?: string;
  escalationReason?: string;
  externalUrl?: string;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (opts.supervisorId) payload.supervisorId = opts.supervisorId;
  if (opts.status) payload.status = opts.status as SupervisorStatus;
  if (opts.summary !== undefined) payload.summary = opts.summary;
  if (opts.incrementInterventions) payload.incrementInterventions = true;
  if (opts.incrementNodeRetry) payload.incrementNodeRetry = opts.incrementNodeRetry;
  if (opts.escalationReason !== undefined) payload.escalationReason = opts.escalationReason;
  if (opts.externalUrl !== undefined) payload.externalUrl = opts.externalUrl;
  if (opts.nodeId) {
    payload.activeNodeId = opts.status === 'completed' || opts.status === 'watching' ? null : opts.nodeId;
  } else if (opts.status === 'completed' || opts.status === 'escalated' || opts.status === 'stopped') {
    payload.activeNodeId = null;
  }

  const parsedOk =
    opts.ok === 'true' || opts.ok === '1'
      ? true
      : opts.ok === 'false' || opts.ok === '0'
        ? false
        : undefined;

  const inferredKind =
    opts.kind ||
    (opts.status === 'completed'
      ? 'complete'
      : opts.status === 'escalated'
        ? 'escalate'
        : opts.status === 'diagnosing'
          ? 'diagnosis'
          : opts.action
            ? 'action'
            : undefined);

  if (inferredKind && (opts.summary || opts.detail || opts.escalationReason)) {
    const event: Record<string, unknown> = {
      kind: inferredKind as SupervisorEvent['kind'],
      summary: opts.summary || opts.escalationReason || inferredKind,
    };
    if (opts.detail) event.detail = opts.detail;
    if (opts.action) event.action = opts.action as SupervisorActionType;
    else if (inferredKind === 'complete') event.action = 'complete';
    else if (inferredKind === 'escalate') event.action = 'escalate';
    if (opts.nodeId) event.nodeId = opts.nodeId;
    if (opts.nodeTitle) event.nodeTitle = opts.nodeTitle;
    if (parsedOk !== undefined) event.ok = parsedOk;
    else if (inferredKind === 'complete') event.ok = true;
    else if (inferredKind === 'escalate') event.ok = false;
    payload.event = event;
  }

  return payload;
}

export type StandaloneToolOutcome =
  | 'success'
  | 'ready'
  | 'waiting'
  | 'failed'
  | 'stopped'
  | 'timeout';

export interface StandaloneToolRunResult {
  ok: boolean;
  outcome: StandaloneToolOutcome;
  serverUrl: string;
  webUrl: string;
  runId: string;
  toolId: string;
  toolName: string;
  name: string;
  cwd?: string;
  status: string;
  exitCode?: number | null;
  pid?: number;
  error?: string;
  waitingReason?: string;
  handoffInstruction?: string;
  externalUrl?: string;
  externalLinks?: Array<{ label: string; url: string; status?: string; meta?: string }>;
  treeViewFile?: string;
  logFile?: string;
  resolvedContext?: Record<string, string>;
  canFollowUp?: boolean;
  outputTail: string;
}

export function tailTextLines(rawText: string | undefined, maxLines = 120, maxChars = 12_000): string {
  if (!rawText) return '';
  const normalized = rawText.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const sliced = lines.slice(-Math.max(1, maxLines)).join('\n');
  return sliced.length > maxChars ? sliced.slice(-maxChars) : sliced;
}

function canFollowUpToolRun(toolRun: ToolRun, manifest?: ToolManifest): boolean | undefined {
  if (!manifest) return undefined;
  if (!manifest.followUp) return false;
  const st = toolRun.state?.status || toolRun.status;
  if (st === 'running') return false;
  const req = manifest.followUp.requiresContext;
  if (!req || req.length === 0) return true;
  const mergedCtx: Record<string, string> = {
    ...(toolRun.baseContext || {}),
    ...(toolRun.cwd ? { cwd: toolRun.cwd } : {}),
    ...(toolRun.state?.resolvedContext || {}),
  };
  return req.every((key) => Boolean(mergedCtx[key]?.trim()));
}

export function buildStandaloneToolRunResult(options: {
  serverUrl: string;
  toolRun: ToolRun;
  outcome?: StandaloneToolOutcome;
  tailLines?: number;
  manifest?: ToolManifest;
}): StandaloneToolRunResult {
  const { serverUrl, toolRun, manifest } = options;
  const st = toolRun.state?.status || toolRun.status;
  const outcome: StandaloneToolOutcome =
    options.outcome ||
    (st === 'success' ||
    st === 'ready' ||
    st === 'waiting' ||
    st === 'failed' ||
    st === 'stopped'
      ? st
      : 'timeout');

  const resolvedContext =
    toolRun.state?.resolvedContext && Object.keys(toolRun.state.resolvedContext).length > 0
      ? toolRun.state.resolvedContext
      : undefined;
  const canFollowUp = canFollowUpToolRun(toolRun, manifest);
  const outputTail = tailTextLines(toolRun.state?.output, options.tailLines ?? 120);

  return {
    ok: outcome === 'success' || outcome === 'ready',
    outcome,
    serverUrl,
    webUrl: buildWebToolRunUrl(serverUrl, toolRun.id),
    runId: toolRun.id,
    toolId: toolRun.toolId,
    toolName: toolRun.toolName,
    name: toolRun.name,
    ...(toolRun.cwd ? { cwd: toolRun.cwd } : {}),
    status: st,
    ...(toolRun.state?.exitCode !== undefined ? { exitCode: toolRun.state.exitCode } : {}),
    ...(toolRun.state?.pid ? { pid: toolRun.state.pid } : {}),
    ...(toolRun.state?.error ? { error: toolRun.state.error } : {}),
    ...(toolRun.state?.waitingReason ? { waitingReason: toolRun.state.waitingReason } : {}),
    ...(toolRun.state?.handoffInstruction
      ? { handoffInstruction: toolRun.state.handoffInstruction }
      : {}),
    ...(toolRun.state?.externalUrl ? { externalUrl: toolRun.state.externalUrl } : {}),
    ...(toolRun.state?.externalLinks?.length
      ? { externalLinks: toolRun.state.externalLinks }
      : {}),
    ...(toolRun.state?.treeViewFile ? { treeViewFile: toolRun.state.treeViewFile } : {}),
    ...(toolRun.state?.logFile ? { logFile: toolRun.state.logFile } : {}),
    ...(resolvedContext ? { resolvedContext } : {}),
    ...(canFollowUp !== undefined ? { canFollowUp } : {}),
    outputTail,
  };
}

export async function waitForStandaloneToolRun(options: {
  serverUrl: string;
  runId: string;
  timeoutSeconds?: number;
  pollIntervalMs?: number;
  tailLines?: number;
  manifest?: ToolManifest;
}): Promise<StandaloneToolRunResult> {
  const { serverUrl, runId, manifest } = options;
  const timeoutMs = Math.max(1, (options.timeoutSeconds ?? 300) * 1000);
  const pollIntervalMs = Math.max(100, Math.min(2000, options.pollIntervalMs ?? 300));
  const deadline = Date.now() + timeoutMs;

  let latest: ToolRun | undefined;
  while (true) {
    const res = await ctlFetchJson<{ toolRun: ToolRun }>(
      serverUrl,
      `/api/tool-runs/${encodeURIComponent(runId)}`
    );
    latest = res.toolRun;
    const st = latest.state?.status || latest.status;
    if (st && st !== 'running' && st !== 'idle') {
      return buildStandaloneToolRunResult({
        serverUrl,
        toolRun: latest,
        tailLines: options.tailLines,
        manifest,
      });
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return buildStandaloneToolRunResult({
        serverUrl,
        toolRun: latest,
        outcome: 'timeout',
        tailLines: options.tailLines,
        manifest,
      });
    }
    await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, remaining)));
  }
}

export function formatStandaloneToolResultMarkdown(result: StandaloneToolRunResult): string {
  const lines: string[] = [];
  lines.push(`## Tool Run Result: \`${result.outcome}\``);
  lines.push(`- Tool: ${result.toolName} (\`${result.toolId}\`)`);
  lines.push(`- Run: ${result.name} (\`${result.runId}\`, status=\`${result.status}\`)`);
  if (result.cwd) {
    lines.push(`- Working Directory: \`${result.cwd}\``);
  }
  if (result.pid) {
    lines.push(`- PID: \`${result.pid}\``);
  }
  if (result.exitCode !== undefined && result.exitCode !== null) {
    lines.push(`- Exit Code: \`${result.exitCode}\``);
  }
  if (result.waitingReason) {
    lines.push(`- Waiting Reason: \`${result.waitingReason}\``);
  }
  if (result.canFollowUp !== undefined) {
    lines.push(`- Follow-Up Available: \`${result.canFollowUp}\``);
  }
  lines.push(`- Web UI: ${result.webUrl}`);
  if (result.externalUrl) {
    lines.push(`- External URL: ${result.externalUrl}`);
  }
  if (result.externalLinks && result.externalLinks.length > 0) {
    lines.push('- External Links:');
    for (const link of result.externalLinks) {
      const meta = [link.status, link.meta].filter(Boolean).join(' · ');
      lines.push(`  - [${link.label}](${link.url})${meta ? ` (${meta})` : ''}`);
    }
  }
  if (result.treeViewFile) {
    lines.push(`- Tree View File: \`${result.treeViewFile}\``);
  }
  if (result.logFile) {
    lines.push(`- Log File: \`${result.logFile}\``);
  }

  if (result.resolvedContext && Object.keys(result.resolvedContext).length > 0) {
    lines.push('');
    lines.push('### Resolved Context');
    for (const [k, v] of Object.entries(result.resolvedContext)) {
      lines.push(`- \`${k}\`: ${v}`);
    }
  }

  if (result.handoffInstruction) {
    lines.push('');
    lines.push('### Handoff Instructions');
    lines.push('```markdown');
    lines.push(result.handoffInstruction.trim());
    lines.push('```');
  }

  if (result.error) {
    lines.push('');
    lines.push('### Error');
    lines.push(result.error);
  }

  if (result.outputTail.trim()) {
    lines.push('');
    lines.push('### Output Tail');
    lines.push('```');
    lines.push(result.outputTail.trimEnd());
    lines.push('```');
  }

  return lines.join('\n');
}
