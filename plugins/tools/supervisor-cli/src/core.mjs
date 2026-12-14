import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { TmindControlClient } from './client.mjs';

const DECISION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['diagnosis', 'action'],
  properties: {
    diagnosis: {
      type: 'string',
      description: '简明扼要的根因诊断（中文，1-3 句）',
    },
    action: {
      type: 'string',
      enum: [
        'follow_up',
        'run_node',
        'continue_node',
        'stop_node',
        'tree_select_and_run',
        'shell',
        'wait',
        'complete',
        'escalate',
      ],
    },
    nodeId: { type: 'string' },
    message: { type: 'string' },
    continueOnSuccess: { type: 'boolean' },
    cascade: { type: 'boolean' },
    waitForCompletion: { type: 'boolean' },
    command: { type: 'string' },
    cwd: { type: 'string' },
    selectedTreeNodeIds: {
      type: 'array',
      items: { type: 'string' },
    },
    waitSeconds: { type: 'number' },
    reason: { type: 'string' },
    nextStep: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['run_node', 'continue_node', 'follow_up', 'stop_node'],
        },
        nodeId: { type: 'string' },
        cascade: { type: 'boolean' },
        message: { type: 'string' },
        continueOnSuccess: { type: 'boolean' },
      },
      required: ['action', 'nodeId'],
    },
  },
};

const DANGEROUS_SHELL_PATTERNS = [
  /(^|[;&|\s])rm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(\/(\s|$)|~(\/|\s|$)|\$HOME(\/|\s|$))/,
  /(^|[;&|\s])(mkfs|fdisk|diskutil\s+erase|shutdown|reboot|halt|poweroff)\b/i,
  /(^|[;&|\s])dd\s+if=/i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  /(^|[;&|\s])git\s+push\b[^\n]*(--force|-f)\b/i,
];

export function isDangerousShellCommand(command) {
  const cmd = String(command || '').trim();
  if (!cmd) return '命令为空';
  for (const re of DANGEROUS_SHELL_PATTERNS) {
    if (re.test(cmd)) {
      return `命令命中高风险安全规则，拒绝自动执行: ${cmd.slice(0, 120)}`;
    }
  }
  return null;
}

export function extractJsonObject(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;

  const tryParse = (str) => {
    try {
      const parsed = JSON.parse(str);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // ignore
    }
    return null;
  };

  const direct = tryParse(text);
  if (direct) {
    // Handle agent-cli --json envelope { reply: "..." } or { text: "..." }
    if (typeof direct.reply === 'string' && !direct.action) {
      const inner = extractJsonObject(direct.reply);
      if (inner) return inner;
    }
    if (typeof direct.text === 'string' && !direct.action) {
      const inner = extractJsonObject(direct.text);
      if (inner) return inner;
    }
    return direct;
  }

  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    const inside = tryParse(fenceMatch[1].trim());
    if (inside) return inside;
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const sliced = tryParse(text.slice(firstBrace, lastBrace + 1));
    if (sliced) return sliced;
  }

  return null;
}

export function computeFailureFingerprint(snapshot) {
  const parts = [];
  for (const node of snapshot.nodes || []) {
    if (node.kind !== 'tool') continue;
    const failedItems = node.treeViewSummary?.failedItems || [];
    if (node.status === 'failed' || node.stalledAt || failedItems.length > 0) {
      const lastErrLine = String(node.error || node.outputTail || '')
        .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[^\s]*/g, '<ts>')
        .replace(/\b\d+ms\b/g, '<ms>')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(-3)
        .join('|');
      const failedKeys = failedItems
        .map((it) => `${it.id}:${it.status}:${String(it.error || '').slice(0, 120)}`)
        .sort()
        .join(';');
      parts.push(`${node.id}|${node.status}|${node.exitCode ?? ''}|${Boolean(node.stalledAt)}|${failedKeys}|${lastErrLine}`);
    }
  }
  if (parts.length === 0) return null;
  return crypto.createHash('sha1').update(parts.sort().join('\n')).digest('hex').slice(0, 12);
}

export function isPipelineHealthyAndDone(snapshot) {
  const toolNodes = (snapshot.nodes || []).filter((n) => n.kind === 'tool');
  if (toolNodes.length === 0) return true;
  for (const node of toolNodes) {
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runSubprocess(command, { cwd, env, timeoutMs = 120_000 } = {}) {
  const shell = process.env.SHELL || '/bin/zsh';
  return new Promise((resolve) => {
    const child = spawn(shell, ['-c', command], {
      cwd: cwd && fs.existsSync(cwd) ? cwd : process.cwd(),
      env: { ...process.env, ...(env || {}) },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            try {
              process.kill(-child.pid, 'SIGTERM');
            } catch {
              try {
                child.kill('SIGTERM');
              } catch {
                // ignore
              }
            }
            setTimeout(() => {
              try {
                process.kill(-child.pid, 'SIGKILL');
              } catch {
                // ignore
              }
            }, 1500).unref?.();
          }, timeoutMs)
        : null;
    timer?.unref?.();

    child.stdout?.on('data', (buf) => {
      stdout = (stdout + buf.toString('utf-8')).slice(-60_000);
    });
    child.stderr?.on('data', (buf) => {
      stderr = (stderr + buf.toString('utf-8')).slice(-60_000);
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ ok: false, exitCode: 1, stdout, stderr: `${stderr}\n${err.message}`.trim(), timedOut });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ ok: code === 0 && !timedOut, exitCode: code, stdout, stderr, timedOut });
    });
  });
}

function buildDecisionPrompt({ snapshot, triggers, logsByNode, history, config }) {
  const goalText = config.goal || '让所有流水线节点成功执行，且所有自动化测试/导图用例无失败或阻塞项';
  const nodeLines = (snapshot.nodes || [])
    .filter((n) => n.kind === 'tool')
    .map((n) => {
      const caps = (n.capabilities || []).join(', ');
      const parts = [
        `- id=${n.id}`,
        `parent=${n.parentId}`,
        `title="${n.resolvedTitle || n.title}"`,
        `tool=${n.toolId || 'unknown'} (${n.toolName || ''})`,
        `mode=${n.mode || 'oneshot'}`,
        `status=${n.status}${n.waitingReason ? `(${n.waitingReason})` : ''}`,
        n.attemptCount ? `attempts=${n.attemptCount}` : null,
        n.stalledAt ? `STALLED_AT=${n.stalledAt}` : null,
        n.exitCode !== undefined && n.exitCode !== null ? `exitCode=${n.exitCode}` : null,
        n.supportsFollowUp ? `followUp=${n.canFollowUpNow ? 'READY' : 'unavailable'}` : null,
        n.allowSupervisorContinue === false ? 'HUMAN_GATE_ONLY=true' : null,
        caps ? `capabilities=[${caps}]` : null,
        n.cwd ? `cwd="${n.cwd}"` : null,
        n.description ? `desc="${n.description}"` : null,
        n.error ? `error="${n.error}"` : null,
      ].filter(Boolean);
      let block = parts.join(' | ');
      if (n.treeViewSummary?.stats) {
        const s = n.treeViewSummary.stats;
        block += `\n  treeView(${n.treeViewSummary.selectable ? 'selectable' : 'readonly'}): passed=${s.passed} failed=${s.failed} blocked=${s.blocked} running=${s.running} pending=${s.pending}`;
        if (n.treeViewSummary.failedItems?.length > 0) {
          for (const item of n.treeViewSummary.failedItems.slice(0, 10)) {
            block += `\n    * [${item.status}] id=${item.id} "${item.path}"${item.error ? ` error="${item.error.slice(0, 260)}"` : ''}${item.screenshotPath ? ` screenshot="${item.screenshotPath}"` : ''}${item.reportPath ? ` report="${item.reportPath}"` : ''}`;
            if (item.logSnippet) {
              block += `\n      snippet: ${item.logSnippet.slice(-400).replace(/\n+/g, ' ')}`;
            }
          }
        }
      }
      return block;
    })
    .join('\n');

  const triggerText = (triggers || [])
    .map((t) => `- [${t.kind}] ${t.nodeId ? `(node=${t.nodeId}) ` : ''}${t.summary}`)
    .join('\n');

  const logSections = Object.entries(logsByNode || {})
    .map(([nodeId, text]) => `### Node ${nodeId} 日志尾部\n\`\`\`\n${String(text || '').slice(-4000)}\n\`\`\``)
    .join('\n\n');

  const historyText = (history || [])
    .slice(-12)
    .map((e) => `- [R${e.round}/${e.kind}${e.action ? `:${e.action}` : ''}] ${e.summary}`)
    .join('\n');

  return `你是一个事件驱动的通用流水线监工（Supervisor），负责盯紧当前工作流轮次直至达成目标。
你不绑定任何特定插件，必须完全根据节点元数据、日志和结构化树结果做出精准、最小代价的决策。

## 目标 (Goal)
${goalText}

## 当前轮次信息
- Workflow: ${snapshot.workflow?.name || snapshot.workflow?.id}
- Run: ${snapshot.run?.name || snapshot.run?.id} (status=${snapshot.run?.status})
- 预算: 已介入 ${snapshot.run?.supervisor?.interventions ?? 0} / ${config.maxInterventions} 次，单节点最大重试 ${config.maxNodeRetries} 次
- 允许轻量 Shell 修环境: ${config.allowShell ? '是（仅限轻量环境修复，禁止破坏性命令）' : '否（禁用 shell）'}

## 本次唤醒触发事件
${triggerText || '- (manual check)'}

## 流水线节点拓扑与实时状态
${nodeLines || '(无工具节点)'}

${logSections ? `## 相关节点日志证据\n${logSections}` : ''}

${historyText ? `## 历史监工轨迹\n${historyText}` : ''}

## 决策准则（极其重要）
1. **代码/业务 Bug 闭环**：如果测试/构建/校验节点失败、卡死，或完成后 treeView 中存在 failed/blocked 用例，先分析根因：
   - 若上游存在 \`followUp=READY\` 的编码/对话会话节点，优先使用 \`action: "follow_up"\` 向该节点发送**完整、结构化、可直接动手的修复指令**（包含失败用例名、报错栈、相关截图/报告路径、复现方式），设 \`continueOnSuccess: false\`、\`waitForCompletion: true\`，并在 \`nextStep\` 中指定修复完成后要重新执行的节点（例如 \`{ "action": "run_node", "nodeId": "<测试节点ID>", "cascade": true }\`）。
   - 如果报错源于上游 \`daemon\` 服务崩溃或未就绪，先重启该 daemon 节点或修复代码后再重启服务并重跑测试。
2. **卡死处理**：若节点触发 \`node:stalled\`，先看日志判断是慢速正常推进（用 \`action: "wait"\`）还是真正挂死（用 \`action: "stop_node"\`，必要时配合 \`nextStep\` 或在下一轮修复重跑）。
3. **轻量环境自愈**：仅当确认是环境类卡点（如端口占用、锁文件残留、缺失本地依赖、临时进程卡住）且允许 shell 时，用 \`action: "shell"\` 执行简短安全的修复命令，并用 \`nextStep\` 重跑受影响节点。不要用 shell 直接越权篡改业务代码（业务代码优先交给支持 \`followUp\` 的开发节点）。
4. **人工闸门尊重**：若节点标有 \`HUMAN_GATE_ONLY=true\` 且处于 \`waiting\`，严禁调用 \`continue_node\` 自动放行，请使用 \`escalate\` 请人工确认。
5. **等待中的会话节点**：如果普通 \`waiting\` 节点（非 \`HUMAN_GATE_ONLY\`）卡在等待推进，且上游已有明确目标/任务未完成，可用 \`continue_node\` 推进或 \`follow_up\` 追加明确指示。
6. **目标达成**：如果所有必要节点均 \`success\` 或 \`ready\`，且无失败/阻塞用例，且满足 Goal，返回 \`action: "complete"\`。
7. **无法自动解决**：遇到需要人工凭证/权限、需求歧义、或连续无进展时，返回 \`action: "escalate"\` 并在 \`reason\` 中给出清晰排查结论与建议动作。

请严格只输出一个符合 JSON Schema 的 JSON 对象，不要输出任何额外说明文字。`;
}

async function askAiDecision({ prompt, config, aiCmd }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-supervisor-'));
  const promptFile = path.join(tmpDir, 'prompt.md');
  const schemaFile = path.join(tmpDir, 'schema.json');
  fs.writeFileSync(promptFile, prompt, 'utf-8');
  fs.writeFileSync(schemaFile, JSON.stringify(DECISION_SCHEMA, null, 2), 'utf-8');

  try {
    let cmd;
    if (aiCmd) {
      cmd = aiCmd;
    } else {
      const parts = [
        'agent-cli run --caller supervisor --mode text --json',
        `--prompt-file ${shellQuote(promptFile)}`,
        `--output-schema ${shellQuote(schemaFile)}`,
      ];
      if (config.profile) {
        parts.push(`--profile ${shellQuote(config.profile)}`);
      }
      if (config.model) {
        parts.push(`--model ${shellQuote(config.model)}`);
      }
      cmd = parts.join(' ');
    }

    const res = await runSubprocess(cmd, {
      timeoutMs: 180_000,
      env: {
        TMIND_SUPERVISOR_PROMPT_FILE: promptFile,
        TMIND_SUPERVISOR_SCHEMA_FILE: schemaFile,
      },
    });

    const parsed = extractJsonObject(res.stdout) || extractJsonObject(res.stderr);
    if (!parsed || typeof parsed.action !== 'string') {
      const errDetail = (res.stderr || res.stdout || 'empty response').trim().slice(-1000);
      throw new Error(`监工决策模型返回无效结果 (exit=${res.exitCode}): ${errDetail}`);
    }
    return parsed;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function shellQuote(str) {
  return `'${String(str ?? '').replace(/'/g, `'\\''`)}'`;
}

async function waitForNodeSettled(client, nodeId, { timeoutMs = 900_000, pollMs = 1000 } = {}) {
  const start = Date.now();
  // Brief grace period so server transitions node to 'running'
  await sleep(300);
  while (Date.now() - start < timeoutMs) {
    const snap = await client.inspect();
    const node = (snap.nodes || []).find((n) => n.id === nodeId);
    if (!node) return null;
    if (node.status !== 'running') {
      return node;
    }
    await sleep(pollMs);
  }
  return null;
}

function findNodeTitle(snapshot, nodeId) {
  const node = (snapshot.nodes || []).find((n) => n.id === nodeId);
  return node?.resolvedTitle || node?.title || nodeId;
}

function findDefaultCwd(snapshot, nodeId) {
  if (nodeId) {
    const target = (snapshot.nodes || []).find((n) => n.id === nodeId);
    if (target?.cwd) return target.cwd;
  }
  for (const node of snapshot.nodes || []) {
    if (node.cwd) return node.cwd;
  }
  return process.cwd();
}

async function executeNextStep(client, snapshot, nextStep) {
  if (!nextStep || !nextStep.action || !nextStep.nodeId) return;
  const targetTitle = findNodeTitle(snapshot, nextStep.nodeId);
  if (nextStep.action === 'run_node') {
    await client.report({
      status: 'acting',
      activeNodeId: nextStep.nodeId,
      incrementNodeRetry: nextStep.nodeId,
      summary: `重新执行节点「${targetTitle}」`,
      event: {
        kind: 'action',
        action: 'run_node',
        nodeId: nextStep.nodeId,
        nodeTitle: targetTitle,
        summary: `重新执行节点「${targetTitle}」${nextStep.cascade ? '（并继续下游）' : ''}`,
      },
    });
    await client.runNode(nextStep.nodeId, { cascade: Boolean(nextStep.cascade) });
  } else if (nextStep.action === 'continue_node') {
    const nodeMeta = (snapshot.nodes || []).find((n) => n.id === nextStep.nodeId);
    if (nodeMeta?.allowSupervisorContinue === false) {
      throw new Error(`节点「${targetTitle}」为人工安全闸门，禁止自动放行`);
    }
    await client.report({
      status: 'acting',
      activeNodeId: nextStep.nodeId,
      summary: `推进节点「${targetTitle}」继续下游`,
      event: {
        kind: 'action',
        action: 'continue_node',
        nodeId: nextStep.nodeId,
        nodeTitle: targetTitle,
        summary: `推进节点「${targetTitle}」继续下游`,
      },
    });
    await client.continueNode(nextStep.nodeId);
  } else if (nextStep.action === 'follow_up' && nextStep.message) {
    await client.report({
      status: 'acting',
      activeNodeId: nextStep.nodeId,
      summary: `向「${targetTitle}」追加指令`,
      event: {
        kind: 'action',
        action: 'follow_up',
        nodeId: nextStep.nodeId,
        nodeTitle: targetTitle,
        summary: `向「${targetTitle}」发送指令`,
        detail: nextStep.message,
      },
    });
    await client.followUpNode(nextStep.nodeId, nextStep.message, {
      continueOnSuccess: Boolean(nextStep.continueOnSuccess),
    });
  } else if (nextStep.action === 'stop_node') {
    await client.stopNode(nextStep.nodeId);
  }
}

export async function runWatchLoop(options) {
  const client = new TmindControlClient(options.serverUrl, options.workflowId, options.runId);
  const aiCmd = options.aiCmd || process.env.SUPERVISOR_AI_CMD || '';

  let lastFailureFingerprint = null;
  let sameFingerprintStreak = 0;
  let pendingSyntheticTriggers = [];

  const loadConfigFromSnapshot = (snap) => {
    const raw = snap.run?.supervisor?.config || {};
    return {
      goal: raw.goal || process.env.TMIND_SUPERVISOR_GOAL || '',
      maxInterventions:
        raw.maxInterventions ??
        (Number.parseInt(process.env.TMIND_SUPERVISOR_MAX_INTERVENTIONS || '10', 10) || 10),
      maxNodeRetries:
        raw.maxNodeRetries ??
        (Number.parseInt(process.env.TMIND_SUPERVISOR_MAX_NODE_RETRIES || '3', 10) || 3),
      allowShell:
        typeof raw.allowShell === 'boolean'
          ? raw.allowShell
          : process.env.TMIND_SUPERVISOR_ALLOW_SHELL !== '0',
      profile: raw.profile || process.env.TMIND_SUPERVISOR_PROFILE || '',
      model: raw.model || process.env.TMIND_SUPERVISOR_MODEL || '',
    };
  };

  while (true) {
    let triggers = [];
    if (pendingSyntheticTriggers.length > 0) {
      triggers = pendingSyntheticTriggers.splice(0, pendingSyntheticTriggers.length);
    } else {
      let pollRes;
      try {
        pollRes = await client.nextTrigger(options.pollWaitMs ?? 25_000);
      } catch (err) {
        // Server went away or run deleted
        console.error(`[supervisor-cli] nextTrigger error: ${err instanceof Error ? err.message : String(err)}`);
        return 0;
      }
      if (!pollRes.active) {
        return 0;
      }
      triggers = pollRes.triggers || [];
    }

    if (triggers.length === 0) {
      continue;
    }

    let snapshot;
    let supInfo;
    try {
      [snapshot, supInfo] = await Promise.all([client.inspect(), client.getSupervisor()]);
    } catch (err) {
      console.error(`[supervisor-cli] inspect error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }

    const config = loadConfigFromSnapshot(snapshot);
    const supState = snapshot.run?.supervisor;
    const interventions = supState?.interventions ?? 0;
    const nodeRetries = supState?.nodeRetries || {};

    // Fast-path: if run settled cleanly with all nodes healthy & no custom goal requiring extra check
    const hasUserGuidance = triggers.some((t) => t.kind === 'user_guidance');
    const isHealthy = isPipelineHealthyAndDone(snapshot);
    if (isHealthy && !hasUserGuidance && !config.goal) {
      await client.report({
        status: 'completed',
        activeNodeId: null,
        summary: '所有流水线节点已成功完成，无失败项',
        event: {
          kind: 'complete',
          action: 'complete',
          summary: '流水线验收通过，目标达成',
          ok: true,
        },
      });
      return 0;
    }

    // Record incoming trigger summary
    const triggerHeadline = triggers.map((t) => t.summary).join('；');
    await client.report({
      status: 'diagnosing',
      activeNodeId: triggers[0]?.nodeId || null,
      summary: `诊断中：${triggerHeadline.slice(0, 120)}`,
      event: {
        kind: 'trigger',
        trigger: triggers[0]?.kind,
        ...(triggers[0]?.nodeId ? { nodeId: triggers[0].nodeId } : {}),
        ...(triggers[0]?.nodeTitle ? { nodeTitle: triggers[0].nodeTitle } : {}),
        summary: triggerHeadline,
      },
    });

    // Guardrail 1: Budget check (unless user explicitly sent fresh guidance)
    if (!hasUserGuidance && interventions >= config.maxInterventions) {
      const reason = `已达到最大监工介入次数上限 (${interventions}/${config.maxInterventions})，请人工检查后决定是否继续`;
      await client.report({
        status: 'escalated',
        activeNodeId: null,
        summary: reason,
        escalationReason: reason,
        event: {
          kind: 'escalate',
          action: 'escalate',
          summary: reason,
          ok: false,
        },
      });
      return 0;
    }

    // Guardrail 2: Same-error fingerprint circuit breaker
    const fingerprint = computeFailureFingerprint(snapshot);
    if (!hasUserGuidance && fingerprint) {
      if (fingerprint === lastFailureFingerprint) {
        sameFingerprintStreak += 1;
      } else {
        lastFailureFingerprint = fingerprint;
        sameFingerprintStreak = 1;
      }
      if (sameFingerprintStreak >= 3) {
        const reason = '同一卡点连续多轮复现且无实质进展，已触发熔断并升级给人工处理';
        await client.report({
          status: 'escalated',
          activeNodeId: null,
          summary: reason,
          escalationReason: reason,
          event: {
            kind: 'escalate',
            action: 'escalate',
            summary: reason,
            ok: false,
          },
        });
        return 0;
      }
    } else if (!fingerprint) {
      lastFailureFingerprint = null;
      sameFingerprintStreak = 0;
    }

    // Collect relevant logs for failed / stalled / waiting / tree-issue / daemon nodes
    const logsByNode = {};
    const targetLogNodeIds = new Set();
    for (const t of triggers) {
      if (t.nodeId) targetLogNodeIds.add(t.nodeId);
    }
    for (const n of snapshot.nodes || []) {
      if (n.kind !== 'tool') continue;
      const hasTreeFailures = (n.treeViewSummary?.failedItems?.length || 0) > 0;
      if (
        n.status === 'failed' ||
        n.status === 'waiting' ||
        n.stalledAt ||
        hasTreeFailures ||
        (n.mode === 'daemon' && targetLogNodeIds.size > 0)
      ) {
        targetLogNodeIds.add(n.id);
      }
    }
    await Promise.all(
      Array.from(targetLogNodeIds).map(async (nid) => {
        try {
          const logData = await client.getLogs(nid, 160);
          if (logData?.logs) {
            logsByNode[nid] = logData.logs;
          }
        } catch {
          // ignore log fetch failure
        }
      })
    );

    const prompt = buildDecisionPrompt({
      snapshot,
      triggers,
      logsByNode,
      history: supInfo?.events || [],
      config,
    });

    let decision;
    try {
      decision = await askAiDecision({ prompt, config, aiCmd });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await client.report({
        status: 'escalated',
        activeNodeId: null,
        summary: `监工推理失败：${msg.slice(0, 160)}`,
        escalationReason: msg,
        event: {
          kind: 'escalate',
          action: 'escalate',
          summary: `监工推理失败，请人工介入`,
          detail: msg,
          ok: false,
        },
      });
      return 0;
    }

    const diagnosis = String(decision.diagnosis || '').trim() || '完成状态分析';
    await client.report({
      status: 'acting',
      activeNodeId: decision.nodeId || null,
      summary: diagnosis,
      event: {
        kind: 'diagnosis',
        ...(decision.nodeId ? { nodeId: decision.nodeId } : {}),
        ...(decision.nodeId ? { nodeTitle: findNodeTitle(snapshot, decision.nodeId) } : {}),
        summary: diagnosis,
      },
    });

    // Execute decided action
    try {
      const action = decision.action;

      if (action === 'complete') {
        const reason = String(decision.reason || diagnosis || '目标已达成');
        await client.report({
          status: 'completed',
          activeNodeId: null,
          summary: reason,
          event: {
            kind: 'complete',
            action: 'complete',
            summary: reason,
            ok: true,
          },
        });
        return 0;
      }

      if (action === 'escalate') {
        const reason = String(decision.reason || diagnosis || '需要人工确认或介入');
        await client.report({
          status: 'escalated',
          activeNodeId: decision.nodeId || null,
          summary: reason,
          escalationReason: reason,
          event: {
            kind: 'escalate',
            action: 'escalate',
            ...(decision.nodeId ? { nodeId: decision.nodeId } : {}),
            ...(decision.nodeId ? { nodeTitle: findNodeTitle(snapshot, decision.nodeId) } : {}),
            summary: reason,
            ok: false,
          },
        });
        return 0;
      }

      if (action === 'wait') {
        const waitSec = Math.max(5, Math.min(60, Number(decision.waitSeconds) || 20));
        await client.report({
          status: 'watching',
          activeNodeId: decision.nodeId || null,
          summary: `等待 ${waitSec}s 后继续观察`,
          event: {
            kind: 'action',
            action: 'wait',
            ...(decision.nodeId ? { nodeId: decision.nodeId } : {}),
            summary: `暂缓处理，等待 ${waitSec}s 观察进展`,
          },
        });
        await sleep(waitSec * 1000);
        continue;
      }

      // Check per-node retry limit for mutating/retrying actions
      const retryTargetId =
        action === 'run_node' || action === 'tree_select_and_run'
          ? decision.nodeId
          : decision.nextStep?.action === 'run_node'
            ? decision.nextStep.nodeId
            : undefined;
      if (retryTargetId && !hasUserGuidance && (nodeRetries[retryTargetId] || 0) >= config.maxNodeRetries) {
        const targetTitle = findNodeTitle(snapshot, retryTargetId);
        const reason = `节点「${targetTitle}」已重试 ${nodeRetries[retryTargetId]}/${config.maxNodeRetries} 次仍未通过，已暂停并请求人工介入`;
        await client.report({
          status: 'escalated',
          activeNodeId: retryTargetId,
          summary: reason,
          escalationReason: reason,
          event: {
            kind: 'escalate',
            action: 'escalate',
            nodeId: retryTargetId,
            nodeTitle: targetTitle,
            summary: reason,
            ok: false,
          },
        });
        return 0;
      }

      if (action === 'follow_up') {
        const nodeId = decision.nodeId;
        const message = String(decision.message || '').trim();
        if (!nodeId || !message) {
          throw new Error('follow_up 动作缺少 nodeId 或 message');
        }
        const targetTitle = findNodeTitle(snapshot, nodeId);
        const hasNextStep = Boolean(decision.nextStep?.nodeId);
        const continueOnSuccess = hasNextStep ? false : Boolean(decision.continueOnSuccess);
        const shouldWait = decision.waitForCompletion !== false && hasNextStep;

        await client.report({
          status: 'acting',
          incrementInterventions: true,
          activeNodeId: nodeId,
          summary: `向「${targetTitle}」派发修复任务`,
          event: {
            kind: 'action',
            action: 'follow_up',
            nodeId,
            nodeTitle: targetTitle,
            summary: `向「${targetTitle}」发送指令`,
            detail: message,
          },
        });

        await client.followUpNode(nodeId, message, { continueOnSuccess });

        if (shouldWait) {
          const settled = await waitForNodeSettled(client, nodeId);
          const ok = settled && (settled.status === 'success' || settled.status === 'waiting' || settled.status === 'ready');
          await client.report({
            status: ok ? 'acting' : 'watching',
            activeNodeId: nodeId,
            summary: ok
              ? `「${targetTitle}」已完成处理，准备衔接下一步`
              : `「${targetTitle}」处理结束 (status=${settled?.status || 'unknown'})`,
            event: {
              kind: 'result',
              action: 'follow_up',
              nodeId,
              nodeTitle: targetTitle,
              summary: ok
                ? `「${targetTitle}」响应完成`
                : `「${targetTitle}」未正常完成 (${settled?.status || 'timeout'})`,
              ok: Boolean(ok),
            },
          });
          if (ok && decision.nextStep) {
            await executeNextStep(client, snapshot, decision.nextStep);
          }
        }

        await client.report({
          status: 'watching',
          activeNodeId: decision.nextStep?.nodeId || null,
          summary: '已派发动作，等待流水线执行结果',
        });
        continue;
      }

      if (action === 'run_node') {
        const nodeId = decision.nodeId;
        if (!nodeId) throw new Error('run_node 动作缺少 nodeId');
        const targetTitle = findNodeTitle(snapshot, nodeId);
        const cascade = decision.cascade !== false;
        await client.report({
          status: 'acting',
          incrementInterventions: true,
          incrementNodeRetry: nodeId,
          activeNodeId: nodeId,
          summary: `重跑节点「${targetTitle}」`,
          event: {
            kind: 'action',
            action: 'run_node',
            nodeId,
            nodeTitle: targetTitle,
            summary: `重新执行节点「${targetTitle}」${cascade ? '（并继续下游）' : ''}`,
          },
        });
        await client.runNode(nodeId, { cascade });
        await client.report({
          status: 'watching',
          activeNodeId: nodeId,
          summary: `已触发「${targetTitle}」，持续监听`,
        });
        continue;
      }

      if (action === 'tree_select_and_run') {
        const nodeId = decision.nodeId;
        if (!nodeId) throw new Error('tree_select_and_run 动作缺少 nodeId');
        const targetTitle = findNodeTitle(snapshot, nodeId);
        const selectedIds = Array.isArray(decision.selectedTreeNodeIds)
          ? decision.selectedTreeNodeIds.filter((x) => typeof x === 'string' && x.trim())
          : [];
        if (selectedIds.length > 0) {
          const treeData = await client.getTree(nodeId);
          if (treeData?.tree?.root?.id) {
            await client.updateTreeSelection(nodeId, {
              nodeId: treeData.tree.root.id,
              enabled: false,
              cascade: true,
            });
            await client.updateTreeSelection(nodeId, {
              nodeIds: selectedIds,
              enabled: true,
              cascade: true,
            });
          }
        }
        await client.report({
          status: 'acting',
          incrementInterventions: true,
          incrementNodeRetry: nodeId,
          activeNodeId: nodeId,
          summary: `定向重跑「${targetTitle}」(${selectedIds.length} 项)`,
          event: {
            kind: 'action',
            action: 'tree_select',
            nodeId,
            nodeTitle: targetTitle,
            summary: `勾选 ${selectedIds.length} 个目标项并重跑「${targetTitle}」`,
            detail: selectedIds.join(', '),
          },
        });
        await client.runNode(nodeId, { cascade: decision.cascade !== false });
        await client.report({
          status: 'watching',
          activeNodeId: nodeId,
          summary: `已定向重跑「${targetTitle}」，持续监听`,
        });
        continue;
      }

      if (action === 'continue_node') {
        const nodeId = decision.nodeId;
        if (!nodeId) throw new Error('continue_node 动作缺少 nodeId');
        const targetNode = (snapshot.nodes || []).find((n) => n.id === nodeId);
        const targetTitle = findNodeTitle(snapshot, nodeId);
        if (targetNode?.allowSupervisorContinue === false) {
          const reason = `节点「${targetTitle}」标记为人工安全闸门，需要人工确认后再继续`;
          await client.report({
            status: 'escalated',
            activeNodeId: nodeId,
            summary: reason,
            escalationReason: reason,
            event: {
              kind: 'escalate',
              action: 'escalate',
              nodeId,
              nodeTitle: targetTitle,
              summary: reason,
              ok: false,
            },
          });
          return 0;
        }
        await client.report({
          status: 'acting',
          incrementInterventions: true,
          activeNodeId: nodeId,
          summary: `放行节点「${targetTitle}」并继续下游`,
          event: {
            kind: 'action',
            action: 'continue_node',
            nodeId,
            nodeTitle: targetTitle,
            summary: `推进节点「${targetTitle}」继续下游`,
          },
        });
        await client.continueNode(nodeId);
        await client.report({
          status: 'watching',
          activeNodeId: null,
          summary: `已推进「${targetTitle}」，继续监督后续节点`,
        });
        continue;
      }

      if (action === 'stop_node') {
        const nodeId = decision.nodeId;
        if (!nodeId) throw new Error('stop_node 动作缺少 nodeId');
        const targetTitle = findNodeTitle(snapshot, nodeId);
        await client.report({
          status: 'acting',
          incrementInterventions: true,
          activeNodeId: nodeId,
          summary: `停止卡住的节点「${targetTitle}」`,
          event: {
            kind: 'action',
            action: 'stop_node',
            nodeId,
            nodeTitle: targetTitle,
            summary: `终止卡住的节点「${targetTitle}」`,
          },
        });
        await client.stopNode(nodeId);
        if (decision.nextStep) {
          await executeNextStep(client, snapshot, decision.nextStep);
          await client.report({
            status: 'watching',
            activeNodeId: decision.nextStep.nodeId || null,
            summary: '已停止卡死节点并触发后续恢复动作',
          });
        } else {
          // Immediately re-evaluate after stopping a hung node
          pendingSyntheticTriggers.push({
            id: `synth-${Date.now()}`,
            kind: 'node:stalled',
            timestamp: new Date().toISOString(),
            nodeId,
            nodeTitle: targetTitle,
            summary: `已停止卡死节点「${targetTitle}」，请决定修复与重跑方案`,
          });
        }
        continue;
      }

      if (action === 'shell') {
        if (!config.allowShell) {
          throw new Error('当前轮次已禁用监工 Shell 权限');
        }
        const cmd = String(decision.command || '').trim();
        const blockReason = isDangerousShellCommand(cmd);
        if (blockReason) {
          throw new Error(blockReason);
        }
        const cwd = decision.cwd || findDefaultCwd(snapshot, decision.nodeId);
        await client.report({
          status: 'acting',
          incrementInterventions: true,
          activeNodeId: decision.nodeId || null,
          summary: `执行环境修复命令`,
          event: {
            kind: 'action',
            action: 'shell',
            ...(decision.nodeId ? { nodeId: decision.nodeId } : {}),
            summary: `执行轻量环境修复：${cmd.slice(0, 120)}`,
            detail: `cwd: ${cwd}\n$ ${cmd}`,
          },
        });
        const shellRes = await runSubprocess(cmd, { cwd, timeoutMs: 60_000 });
        const outputSummary = [shellRes.stdout, shellRes.stderr].filter(Boolean).join('\n').trim().slice(-2000);
        await client.report({
          status: shellRes.ok ? 'acting' : 'watching',
          event: {
            kind: 'result',
            action: 'shell',
            summary: shellRes.ok
              ? '环境修复命令执行成功'
              : `环境修复命令失败 (exit=${shellRes.exitCode ?? 1})`,
            ...(outputSummary ? { detail: outputSummary } : {}),
            ok: shellRes.ok,
          },
        });
        if (shellRes.ok && decision.nextStep) {
          await executeNextStep(client, snapshot, decision.nextStep);
          await client.report({
            status: 'watching',
            activeNodeId: decision.nextStep.nodeId || null,
            summary: '环境修复完成并已重新触发节点',
          });
        } else {
          pendingSyntheticTriggers.push({
            id: `synth-shell-${Date.now()}`,
            kind: 'manual_attach',
            timestamp: new Date().toISOString(),
            ...(decision.nodeId ? { nodeId: decision.nodeId } : {}),
            summary: shellRes.ok
              ? `环境修复命令已完成，请继续推进流水线`
              : `环境修复命令执行失败 (exit=${shellRes.exitCode ?? 1})，请重新诊断`,
          });
        }
        continue;
      }

      throw new Error(`未知监工动作: ${action}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await client.report({
        status: 'escalated',
        activeNodeId: null,
        summary: `监工执行动作失败：${msg.slice(0, 160)}`,
        escalationReason: msg,
        event: {
          kind: 'escalate',
          action: 'escalate',
          summary: `动作执行失败，已暂停请人工介入`,
          detail: msg,
          ok: false,
        },
      });
      return 0;
    }
  }
}

export function parseCliArgs(argv) {
  const [sub, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('--')) continue;
    const eqIdx = token.indexOf('=');
    if (eqIdx > 2) {
      flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
    } else {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    }
  }
  return { subcommand: sub || 'help', flags };
}

export async function main(argv) {
  const { subcommand, flags } = parseCliArgs(argv);
  if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    console.log(`supervisor-cli — Event-driven universal pipeline supervisor for tmind

Usage:
  supervisor-cli watch --server <url> --workflow <workflowId> --run <runId> [--ai-cmd <cmd>]
`);
    return 0;
  }

  if (subcommand === 'watch') {
    const serverUrl = flags.server || process.env.TMIND_SERVER_URL;
    const workflowId = flags.workflow || process.env.TMIND_WORKFLOW_ID;
    const runId = flags.run || process.env.TMIND_RUN_ID;
    if (!serverUrl || !workflowId || !runId) {
      console.error('Missing required options: --server, --workflow, --run');
      return 1;
    }
    return runWatchLoop({
      serverUrl: String(serverUrl),
      workflowId: String(workflowId),
      runId: String(runId),
      aiCmd: typeof flags['ai-cmd'] === 'string' ? flags['ai-cmd'] : undefined,
      pollWaitMs: flags['poll-wait-ms'] ? Number.parseInt(String(flags['poll-wait-ms']), 10) : 25_000,
    });
  }

  console.error(`Unknown subcommand: ${subcommand}`);
  return 1;
}
