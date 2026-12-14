import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from './paths.js';
import { getRunDir } from './run-store.js';
import type { SupervisorConfig, SupervisorEvent, SupervisorRuntimeState } from './types.js';

export const DEFAULT_SUPERVISOR_MAX_INTERVENTIONS = 10;
export const DEFAULT_SUPERVISOR_MAX_NODE_RETRIES = 3;
export const DEFAULT_SUPERVISOR_IDLE_TIMEOUT_MS = 120_000;

export function normalizeSupervisorConfig(
  raw?: Partial<SupervisorConfig> | null
): SupervisorConfig {
  const goal = typeof raw?.goal === 'string' && raw.goal.trim() ? raw.goal.trim() : undefined;
  const maxInterventions =
    typeof raw?.maxInterventions === 'number' &&
    Number.isFinite(raw.maxInterventions) &&
    raw.maxInterventions >= 1
      ? Math.min(50, Math.floor(raw.maxInterventions))
      : DEFAULT_SUPERVISOR_MAX_INTERVENTIONS;
  const maxNodeRetries =
    typeof raw?.maxNodeRetries === 'number' &&
    Number.isFinite(raw.maxNodeRetries) &&
    raw.maxNodeRetries >= 1
      ? Math.min(20, Math.floor(raw.maxNodeRetries))
      : DEFAULT_SUPERVISOR_MAX_NODE_RETRIES;
  const idleTimeoutMs =
    typeof raw?.idleTimeoutMs === 'number' &&
    Number.isFinite(raw.idleTimeoutMs) &&
    raw.idleTimeoutMs >= 0
      ? Math.floor(raw.idleTimeoutMs)
      : DEFAULT_SUPERVISOR_IDLE_TIMEOUT_MS;
  const maxDurationMs =
    typeof raw?.maxDurationMs === 'number' &&
    Number.isFinite(raw.maxDurationMs) &&
    raw.maxDurationMs > 0
      ? Math.floor(raw.maxDurationMs)
      : undefined;
  const allowShell = raw?.allowShell !== false;
  const supervisorToolId =
    typeof raw?.supervisorToolId === 'string' && raw.supervisorToolId.trim()
      ? raw.supervisorToolId.trim()
      : undefined;
  const profile =
    typeof raw?.profile === 'string' && raw.profile.trim() ? raw.profile.trim() : undefined;
  const model =
    typeof raw?.model === 'string' && raw.model.trim() ? raw.model.trim() : undefined;

  return {
    enabled: raw?.enabled !== false,
    ...(goal ? { goal } : {}),
    maxInterventions,
    maxNodeRetries,
    idleTimeoutMs,
    ...(maxDurationMs ? { maxDurationMs } : {}),
    allowShell,
    ...(supervisorToolId ? { supervisorToolId } : {}),
    ...(profile ? { profile } : {}),
    ...(model ? { model } : {}),
  };
}

export function createInitialSupervisorState(
  config: SupervisorConfig,
  previous?: SupervisorRuntimeState
): SupervisorRuntimeState {
  const now = new Date().toISOString();
  const maxInterventions = config.maxInterventions ?? DEFAULT_SUPERVISOR_MAX_INTERVENTIONS;
  const prevContext =
    previous?.context && Object.keys(previous.context).length > 0
      ? { ...previous.context }
      : undefined;
  return {
    status: 'watching',
    config,
    interventions: previous?.interventions ?? 0,
    maxInterventions,
    nodeRetries: previous?.nodeRetries ? { ...previous.nodeRetries } : {},
    ...(prevContext ? { context: prevContext } : {}),
    ...(previous?.externalUrl ? { externalUrl: previous.externalUrl } : {}),
    startedAt: previous?.startedAt || now,
    updatedAt: now,
  };
}

export function getSupervisorEventsFile(workflowId: string, runId?: string): string {
  return path.join(getRunDir(workflowId, runId), 'supervisor.jsonl');
}

export class SupervisorEventStore {
  append(workflowId: string, runId: string, event: SupervisorEvent): SupervisorEvent {
    const filePath = getSupervisorEventsFile(workflowId, runId);
    ensureDir(path.dirname(filePath));
    fs.appendFileSync(filePath, `${JSON.stringify(event)}\n`, 'utf-8');
    return event;
  }

  list(workflowId: string, runId: string, limit = 500): SupervisorEvent[] {
    const filePath = getSupervisorEventsFile(workflowId, runId);
    if (!fs.existsSync(filePath)) {
      return [];
    }
    try {
      const lines = fs
        .readFileSync(filePath, 'utf-8')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const events: SupervisorEvent[] = [];
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as SupervisorEvent;
          if (parsed && typeof parsed.id === 'string' && typeof parsed.summary === 'string') {
            events.push(parsed);
          }
        } catch {
          // skip corrupted line
        }
      }
      return limit > 0 && events.length > limit ? events.slice(-limit) : events;
    } catch {
      return [];
    }
  }
}
