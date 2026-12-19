import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { TmindControlClient } from './client.mjs';
import {
  getSupervisorConfigPath,
  loadSupervisorGlobalConfig,
  parseToolIdList,
  readSupervisorConfigForm,
  writeSupervisorConfigForm,
} from './config.mjs';
import {
  applyRunbookConfigTableEdits,
  buildRunbookConfigTable,
  formatRunbookForPrompt,
  getSupervisorRunbookPath,
  loadSupervisorRunbook,
  persistSupervisorLearnings,
  pruneRunbookEntries,
  recordRunbookEntry,
} from './runbook.mjs';

const VALID_ACTIONS = new Set([
  'follow_up',
  'run_node',
  'continue_node',
  'stop_node',
  'tree_select_and_run',
  'invoke_tool',
  'shell',
  'wait',
  'complete',
  'escalate',
]);

const VALID_NEXT_STEP_ACTIONS = new Set([
  'run_node',
  'continue_node',
  'follow_up',
  'stop_node',
]);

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

export function parseAgentEnvelope(rawText) {
  const text = String(rawText || '').trim();
  if (!text) {
    return { text: '', threadId: '', threadLink: '', error: '', isEnvelope: false };
  }

  const tryParseObj = (str) => {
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

  let obj = tryParseObj(text);
  if (!obj) {
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].startsWith('{')) {
        const candidate = tryParseObj(lines[i]);
        if (candidate) {
          obj = candidate;
          break;
        }
      }
    }
  }

  if (
    obj &&
    typeof obj.action !== 'string' &&
    (typeof obj.reply === 'string' ||
      typeof obj.text === 'string' ||
      typeof obj.threadId === 'string' ||
      typeof obj.backend === 'string')
  ) {
    const innerText =
      typeof obj.reply === 'string'
        ? obj.reply
        : typeof obj.text === 'string'
          ? obj.text
          : '';
    return {
      text: innerText.trim(),
      threadId: typeof obj.threadId === 'string' ? obj.threadId.trim() : '',
      threadLink: typeof obj.threadLink === 'string' ? obj.threadLink.trim() : '',
      error: typeof obj.error === 'string' ? obj.error.trim() : '',
      isEnvelope: true,
    };
  }

  return { text, threadId: '', threadLink: '', error: '', isEnvelope: false };
}

function stripInlineWrappers(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/^\*\*([\s\S]*)\*\*$/, '$1').trim();
  s = s.replace(/^`([^`]*)`$/, '$1').trim();
  s = s.replace(/^["'“”‘’](.*)["'“”‘’]$/, '$1').trim();
  return s;
}

function parseBoolValue(raw) {
  const s = stripInlineWrappers(raw).toLowerCase();
  if (!s) return undefined;
  if (/^(true|yes|y|1|是|开启|启用)$/.test(s)) return true;
  if (/^(false|no|n|0|否|关闭|禁用)$/.test(s)) return false;
  return undefined;
}

function parseActionToken(raw, allowedSet) {
  const cleaned = stripInlineWrappers(raw).toLowerCase();
  if (!cleaned) return '';
  if (allowedSet.has(cleaned)) return cleaned;
  const backtickMatch = String(raw || '').match(/`([a-z_]+)`/i);
  if (backtickMatch && allowedSet.has(backtickMatch[1].toLowerCase())) {
    return backtickMatch[1].toLowerCase();
  }
  const tokenMatch = cleaned.match(
    /\b(follow_up|run_node|continue_node|stop_node|tree_select_and_run|invoke_tool|shell|wait|complete|escalate)\b/
  );
  if (tokenMatch && allowedSet.has(tokenMatch[1])) {
    return tokenMatch[1];
  }
  return '';
}

function parseNodeIdValue(raw) {
  const str = String(raw || '').trim();
  if (!str) return '';
  const backtickMatch = str.match(/`([^`\s]+)`/);
  const candidate = backtickMatch
    ? backtickMatch[1].trim()
    : stripInlineWrappers(str)
        .split(/[\s（(]/)[0]
        ?.trim() || '';
  if (!candidate || /^(无|none|null|n\/a|-|—)$/i.test(candidate)) {
    return '';
  }
  return candidate;
}

function parseIdListValue(raw) {
  const str = stripInlineWrappers(raw);
  if (!str || /^(无|none|null|n\/a|-|—)$/i.test(str)) return [];
  return str
    .split(/[,，、\s]+/)
    .map((item) => stripInlineWrappers(item))
    .filter((item) => item && !/^(无|none|null|-)$/i.test(item));
}

function unwrapCodeFence(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const fenceMatch = text.match(/^```[^\n]*\n([\s\S]*?)\n```$/);
  if (fenceMatch) {
    return fenceMatch[1].trim();
  }
  const innerFence = text.match(/```[^\n]*\n([\s\S]*?)\n```/);
  if (innerFence) {
    return innerFence[1].trim();
  }
  return stripInlineWrappers(text);
}

function mapSectionHeading(rawHeading) {
  const normalized = stripInlineWrappers(rawHeading)
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[：:]\s*$/, '')
    .trim()
    .toLowerCase();
  if (
    normalized === '诊断' ||
    normalized === '根因诊断' ||
    normalized === '状态诊断' ||
    normalized === '分析' ||
    normalized === '根因分析' ||
    normalized === 'diagnosis'
  ) {
    return 'diagnosis';
  }
  if (
    normalized === '决策' ||
    normalized === '决策动作' ||
    normalized === '处理方案' ||
    normalized === '行动' ||
    normalized === '执行决策' ||
    normalized === 'decision'
  ) {
    return 'decision';
  }
  if (
    normalized === '发送指令' ||
    normalized === '修复指令' ||
    normalized === '追加指令' ||
    normalized === '指令内容' ||
    normalized === '指令' ||
    normalized === 'message'
  ) {
    return 'message';
  }
  if (
    normalized === '后续指令' ||
    normalized === '下一步指令' ||
    normalized === 'next message' ||
    normalized === 'next_message'
  ) {
    return 'nextMessage';
  }
  if (
    normalized === '执行命令' ||
    normalized === '修复命令' ||
    normalized === 'shell命令' ||
    normalized === 'shell 命令' ||
    normalized === '命令' ||
    normalized === 'command'
  ) {
    return 'command';
  }
  if (
    normalized === '插件参数' ||
    normalized === '工具参数' ||
    normalized === '参数' ||
    normalized === 'tool params' ||
    normalized === 'tool_params' ||
    normalized === 'params'
  ) {
    return 'toolParams';
  }
  if (
    normalized === '产出上下文' ||
    normalized === '节点上下文' ||
    normalized === '回传上下文' ||
    normalized === '上下文' ||
    normalized === 'output context' ||
    normalized === 'output_context' ||
    normalized === 'context'
  ) {
    return 'outputContext';
  }
  if (
    normalized === '结论' ||
    normalized === '原因' ||
    normalized === '说明' ||
    normalized === '验收结论' ||
    normalized === '升级原因' ||
    normalized === 'reason'
  ) {
    return 'reason';
  }
  if (
    normalized === '沉淀经验' ||
    normalized === '经验沉淀' ||
    normalized === '复盘经验' ||
    normalized === 'learnings' ||
    normalized === 'runbook'
  ) {
    return 'learnings';
  }
  return '';
}

function parseDecisionKeyValues(text) {
  const result = {};
  const nextStep = {};
  const lines = String(text || '').split('\n');

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const cleaned = trimmed.replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, '').trim();
    const sepMatch = cleaned.match(/^([^:：]+?)\s*[:：]\s*(.*)$/);
    if (!sepMatch) continue;
    const rawKey = stripInlineWrappers(sepMatch[1])
      .replace(/[（(][^）)]*[）)]/g, '')
      .trim()
      .toLowerCase();
    const val = sepMatch[2].trim();
    if (!rawKey || !val) continue;

    if (rawKey === '动作' || rawKey === '决策动作' || rawKey === 'action') {
      const act = parseActionToken(val, VALID_ACTIONS);
      if (act) result.action = act;
    } else if (
      rawKey === '目标节点' ||
      rawKey === '节点' ||
      rawKey === '节点id' ||
      rawKey === 'nodeid' ||
      rawKey === 'node'
    ) {
      const nid = parseNodeIdValue(val);
      if (nid) result.nodeId = nid;
    } else if (
      rawKey === '等待秒数' ||
      rawKey === '等待时间' ||
      rawKey === '等待' ||
      rawKey === 'waitseconds'
    ) {
      const numMatch = val.match(/\d+(?:\.\d+)?/);
      if (numMatch) {
        const num = Number(numMatch[0]);
        if (Number.isFinite(num)) result.waitSeconds = num;
      }
    } else if (rawKey === '级联下游' || rawKey === '级联' || rawKey === 'cascade') {
      const b = parseBoolValue(val);
      if (typeof b === 'boolean') result.cascade = b;
    } else if (
      rawKey === '完成后继续下游' ||
      rawKey === '成功后继续下游' ||
      rawKey === '成功后自动推进' ||
      rawKey === '自动推进' ||
      rawKey === 'continueonsuccess'
    ) {
      const b = parseBoolValue(val);
      if (typeof b === 'boolean') result.continueOnSuccess = b;
    } else if (rawKey === '等待完成' || rawKey === 'waitforcompletion') {
      const b = parseBoolValue(val);
      if (typeof b === 'boolean') result.waitForCompletion = b;
    } else if (rawKey === '工作目录' || rawKey === 'cwd') {
      const cwd = stripInlineWrappers(val);
      if (cwd && !/^(无|none|null|-)$/i.test(cwd)) result.cwd = cwd;
    } else if (
      rawKey === '选中用例' ||
      rawKey === '目标用例' ||
      rawKey === '用例id' ||
      rawKey === 'selectedtreenodeids'
    ) {
      const ids = parseIdListValue(val);
      if (ids.length > 0) result.selectedTreeNodeIds = ids;
    } else if (
      rawKey === '插件' ||
      rawKey === '工具' ||
      rawKey === '插件id' ||
      rawKey === '工具id' ||
      rawKey === '目标插件' ||
      rawKey === '目标工具' ||
      rawKey === 'toolid' ||
      rawKey === 'tool'
    ) {
      const tid = parseNodeIdValue(val);
      if (tid) result.toolId = tid;
    } else if (rawKey === '原因' || rawKey === '结论' || rawKey === '说明' || rawKey === 'reason') {
      const reason = stripInlineWrappers(val);
      if (reason && !/^(无|none|null|-)$/i.test(reason)) result.reason = reason;
    } else if (rawKey === '外部链接' || rawKey === '链接' || rawKey === 'externalurl' || rawKey === 'url') {
      const url = stripInlineWrappers(val);
      if (url && !/^(无|none|null|-)$/i.test(url)) result.externalUrl = url;
    } else if (rawKey === '执行命令' || rawKey === '命令' || rawKey === 'command') {
      const cmd = stripInlineWrappers(val);
      if (cmd && !/^(无|none|null|-)$/i.test(cmd)) result.command = cmd;
    } else if (
      rawKey === '后续动作' ||
      rawKey === '下一步动作' ||
      rawKey === 'nextaction' ||
      rawKey === 'nextstep.action'
    ) {
      const act = parseActionToken(val, VALID_NEXT_STEP_ACTIONS);
      if (act) nextStep.action = act;
    } else if (
      rawKey === '后续节点' ||
      rawKey === '下一步节点' ||
      rawKey === 'nextnodeid' ||
      rawKey === 'nextstep.nodeid'
    ) {
      const nid = parseNodeIdValue(val);
      if (nid) nextStep.nodeId = nid;
    } else if (
      rawKey === '后续级联' ||
      rawKey === '下一步级联' ||
      rawKey === 'nextcascade' ||
      rawKey === 'nextstep.cascade'
    ) {
      const b = parseBoolValue(val);
      if (typeof b === 'boolean') nextStep.cascade = b;
    } else if (
      rawKey === '后续继续下游' ||
      rawKey === '下一步继续下游' ||
      rawKey === 'nextstep.continueonsuccess'
    ) {
      const b = parseBoolValue(val);
      if (typeof b === 'boolean') nextStep.continueOnSuccess = b;
    } else if (rawKey === '后续步骤' || rawKey === '下一步' || rawKey === 'nextstep') {
      const act = parseActionToken(val, VALID_NEXT_STEP_ACTIONS);
      if (act) {
        nextStep.action = act;
        const afterAct = val
          .replace(new RegExp(`\`?${act}\`?`, 'i'), '')
          .replace(/^[\s:：\-–—>→]+/, '')
          .trim();
        const nid = parseNodeIdValue(afterAct);
        if (nid) nextStep.nodeId = nid;
        const cascadeMatch = val.match(/(?:cascade|级联(?:下游)?)\s*[:=：]\s*([^\s)）,，]+)/i);
        if (cascadeMatch) {
          const b = parseBoolValue(cascadeMatch[1]);
          if (typeof b === 'boolean') nextStep.cascade = b;
        }
      }
    }
  }

  return { fields: result, nextStep };
}

function parseToolParamsSection(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return undefined;
  const jsonObj = extractJsonObject(text);
  if (jsonObj && typeof jsonObj === 'object' && !Array.isArray(jsonObj)) {
    return jsonObj;
  }
  const parsed = {};
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('```')) continue;
    const cleaned = trimmed.replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, '').trim();
    const sepMatch = cleaned.match(/^([^:：]+?)\s*[:：]\s*(.*)$/);
    if (!sepMatch) continue;
    const key = stripInlineWrappers(sepMatch[1]);
    const valRaw = sepMatch[2].trim();
    if (!key) continue;
    const b = parseBoolValue(valRaw);
    if (typeof b === 'boolean') {
      parsed[key] = b;
    } else if (/^-?\d+(?:\.\d+)?$/.test(stripInlineWrappers(valRaw))) {
      parsed[key] = Number(stripInlineWrappers(valRaw));
    } else {
      parsed[key] = stripInlineWrappers(valRaw);
    }
  }
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

function parseLearningsSection(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return [];
  const unwrapped = unwrapCodeFence(text);
  try {
    const parsed = JSON.parse(unwrapped);
    if (Array.isArray(parsed)) {
      return parsed.filter((item) => item && typeof item === 'object');
    }
    if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.learnings)) {
        return parsed.learnings.filter((item) => item && typeof item === 'object');
      }
      if (parsed.symptom || parsed.trigger || parsed.solution || parsed.workaround) {
        return [parsed];
      }
    }
  } catch {
    // Parse Markdown bullet lines: - [类型] (节点: id) 场景 → 解法
  }

  const out = [];
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('```')) continue;
    const cleaned = trimmed.replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, '').trim();
    const arrowParts = cleaned.split(/\s*(?:→|->)\s*/);
    if (arrowParts.length < 2) continue;
    let left = arrowParts[0].trim();
    const solution = arrowParts.slice(1).join(' → ').replace(/^(?:解法|方案|处理)[:：]\s*/, '').trim();
    let target = 'runbook';
    let nodeId = '';
    let playbook = '';
    const tagMatch = left.match(/^\[([^\]]+)\]\s*/);
    if (tagMatch) {
      const tag = tagMatch[1].trim().toLowerCase();
      if (/节点|测试|plugin|autotest|t3-autotest/.test(tag)) {
        target = 'plugin';
      }
      left = left.slice(tagMatch[0].length).trim();
    }
    const nodeMatch = left.match(/(?:节点|nodeId|node)\s*[:=：]\s*`?([a-z0-9_-]+)`?\s*/i);
    if (nodeMatch) {
      nodeId = nodeMatch[1].trim();
      left = left.replace(nodeMatch[0], '').trim();
    }
    const pbMatch = left.match(/(?:提示词包|playbook)\s*[:=：]\s*`?([a-z0-9_-]+)`?\s*/i);
    if (pbMatch) {
      playbook = pbMatch[1].trim();
      left = left.replace(pbMatch[0], '').trim();
    }
    const symptom = left.replace(/^(?:场景|现象|触发|问题)[:：]\s*/, '').trim();
    if (symptom.length >= 4 && solution.length >= 4) {
      out.push({
        target,
        ...(nodeId ? { nodeId } : {}),
        ...(playbook ? { playbook } : {}),
        symptom,
        solution,
      });
    }
  }
  return out;
}

export function parseMarkdownDecision(rawText) {
  const text = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!text) return null;

  const sections = {
    diagnosis: [],
    decision: [],
    message: [],
    nextMessage: [],
    command: [],
    toolParams: [],
    outputContext: [],
    reason: [],
    learnings: [],
  };
  const preamble = [];
  let current = '';
  let inFence = false;

  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      if (current) sections[current].push(line);
      else preamble.push(line);
      continue;
    }

    if (!inFence) {
      const headingMatch = trimmed.match(/^#{1,4}\s+(.+?)\s*$/);
      if (headingMatch) {
        const mapped = mapSectionHeading(headingMatch[1]);
        if (mapped) {
          current = mapped;
          continue;
        }
      }

      const allowBoldSectionSwitch =
        current !== 'message' &&
        current !== 'nextMessage' &&
        current !== 'command' &&
        current !== 'toolParams' &&
        current !== 'outputContext' &&
        current !== 'learnings';
      if (allowBoldSectionSwitch) {
        const boldMatch = trimmed.match(/^\*\*([^*]+?)\*\*\s*[:：]?\s*(.*)$/);
        if (boldMatch) {
          const mapped = mapSectionHeading(boldMatch[1]);
          if (mapped) {
            current = mapped;
            if (boldMatch[2]?.trim()) {
              sections[current].push(boldMatch[2].trim());
            }
            continue;
          }
        }
      }
    }

    if (current) {
      sections[current].push(line);
    } else {
      preamble.push(line);
    }
  }

  const decisionSource =
    sections.decision.length > 0 ? sections.decision.join('\n') : preamble.join('\n');
  const { fields, nextStep } = parseDecisionKeyValues(decisionSource);
  if (!fields.action || !VALID_ACTIONS.has(fields.action)) {
    return null;
  }

  const diagnosisText = sections.diagnosis.join('\n').trim();
  const messageText = sections.message.join('\n').trim();
  const nextMessageText = sections.nextMessage.join('\n').trim();
  const commandText = unwrapCodeFence(sections.command.join('\n'));
  const toolParams = parseToolParamsSection(sections.toolParams.join('\n'));
  const outputContext = parseToolParamsSection(sections.outputContext.join('\n'));
  const reasonText = sections.reason.join('\n').trim();
  const learnings = parseLearningsSection(sections.learnings.join('\n'));

  const decision = {
    diagnosis: diagnosisText || reasonText || fields.reason || '完成状态分析',
    action: fields.action,
  };

  if (fields.nodeId) decision.nodeId = fields.nodeId;
  if (fields.toolId) decision.toolId = fields.toolId;
  if (toolParams) decision.params = toolParams;
  if (outputContext) {
    const strCtx = {};
    for (const [k, v] of Object.entries(outputContext)) {
      if (v === undefined || v === null) continue;
      const str = typeof v === 'string' ? v.trim() : String(v).trim();
      if (str) strCtx[k] = str;
    }
    if (Object.keys(strCtx).length > 0) {
      decision.context = strCtx;
    }
  }
  if (fields.externalUrl) decision.externalUrl = fields.externalUrl;
  if (messageText) decision.message = messageText;
  if (typeof fields.continueOnSuccess === 'boolean') {
    decision.continueOnSuccess = fields.continueOnSuccess;
  }
  if (typeof fields.cascade === 'boolean') {
    decision.cascade = fields.cascade;
  }
  if (typeof fields.waitForCompletion === 'boolean') {
    decision.waitForCompletion = fields.waitForCompletion;
  }
  if (commandText || fields.command) {
    decision.command = commandText || fields.command;
  }
  if (fields.cwd) decision.cwd = fields.cwd;
  if (fields.selectedTreeNodeIds?.length) {
    decision.selectedTreeNodeIds = fields.selectedTreeNodeIds;
  }
  if (typeof fields.waitSeconds === 'number') {
    decision.waitSeconds = fields.waitSeconds;
  }
  if (reasonText || fields.reason) {
    decision.reason = reasonText || fields.reason;
  }
  if (learnings.length > 0) {
    decision.learnings = learnings;
  }

  if (nextStep.action && nextStep.nodeId && VALID_NEXT_STEP_ACTIONS.has(nextStep.action)) {
    decision.nextStep = {
      action: nextStep.action,
      nodeId: nextStep.nodeId,
      ...(typeof nextStep.cascade === 'boolean' ? { cascade: nextStep.cascade } : {}),
      ...(typeof nextStep.continueOnSuccess === 'boolean'
        ? { continueOnSuccess: nextStep.continueOnSuccess }
        : {}),
      ...(nextMessageText ? { message: nextMessageText } : {}),
    };
  }

  return decision;
}

export function parseDecision(rawText) {
  const envelope = parseAgentEnvelope(rawText);
  const text = envelope.text;
  if (!text) return null;

  // Backwards compatibility: direct JSON decision (e.g., custom --ai-cmd or mock brain)
  if (text.startsWith('{')) {
    const directJson = extractJsonObject(text);
    if (
      directJson &&
      typeof directJson.action === 'string' &&
      VALID_ACTIONS.has(directJson.action)
    ) {
      return directJson;
    }
  }

  // Primary format: human-readable structured Markdown
  const mdDecision = parseMarkdownDecision(text);
  if (mdDecision) {
    return mdDecision;
  }

  // Fallback: fenced or embedded JSON object
  const fallbackJson = extractJsonObject(text);
  if (
    fallbackJson &&
    typeof fallbackJson.action === 'string' &&
    VALID_ACTIONS.has(fallbackJson.action)
  ) {
    return fallbackJson;
  }

  return null;
}

export function getScopedToolNodes(snapshot) {
  const allTools = (snapshot?.nodes || []).filter((n) => n.kind === 'tool');
  const rawScope =
    Array.isArray(snapshot?.run?.scopeNodeIds) && snapshot.run.scopeNodeIds.length > 0
      ? snapshot.run.scopeNodeIds
      : Array.isArray(snapshot?.run?.supervisor?.scopeNodeIds) &&
          snapshot.run.supervisor.scopeNodeIds.length > 0
        ? snapshot.run.supervisor.scopeNodeIds
        : Array.isArray(snapshot?.run?.includedNodeIds) && snapshot.run.includedNodeIds.length > 0
          ? snapshot.run.includedNodeIds
          : null;
  if (!rawScope) {
    return allTools;
  }
  const scopeSet = new Set(rawScope);
  return allTools.filter((n) => scopeSet.has(n.id));
}

export function getUpstreamContextToolNodes(snapshot) {
  const allTools = (snapshot?.nodes || []).filter((n) => n.kind === 'tool');
  const scopedIds = new Set(getScopedToolNodes(snapshot).map((n) => n.id));
  const rawContext =
    Array.isArray(snapshot?.run?.contextNodeIds) && snapshot.run.contextNodeIds.length > 0
      ? snapshot.run.contextNodeIds
      : Array.isArray(snapshot?.run?.supervisor?.contextNodeIds) &&
          snapshot.run.supervisor.contextNodeIds.length > 0
        ? snapshot.run.supervisor.contextNodeIds
        : null;
  if (rawContext) {
    const ctxSet = new Set(rawContext);
    return allTools.filter((n) => ctxSet.has(n.id) && !scopedIds.has(n.id));
  }
  return allTools.filter((n) => n.supervisorRole === 'context' && !scopedIds.has(n.id));
}

export function computeFailureFingerprint(snapshot) {
  const parts = [];
  for (const node of getScopedToolNodes(snapshot)) {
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
  const toolNodes = getScopedToolNodes(snapshot);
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

export function buildSupervisorThreadTitle(snapshot) {
  const wfName = String(snapshot.workflow?.name || snapshot.workflow?.id || '流水线').trim();
  const runName = String(snapshot.run?.name || '').trim();
  const supLabel = String(snapshot.run?.supervisor?.label || '').trim();
  const parts = ['监工', wfName];
  if (runName) parts.push(runName);
  if (supLabel && supLabel !== '全流程') parts.push(supLabel);
  const base = parts.join(' · ');
  return base.length > 64 ? `${base.slice(0, 61)}...` : base;
}

function formatNodeSnapshotLine(n) {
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
    n.waitingReason === 'supervisor' ? 'SUPERVISOR_HANDOFF=true' : null,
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
}

const NEGATED_AUTO_APPROVE_RE =
  /(?:禁止|不要|不得|不可|严禁|不允许|不能|请勿|切勿|do\s+not|don't|never|forbid|disallow)\s*(?:任何|高风险|需确认|所有)?(?:插件|工具)?\s*(?:免确认|无需确认|无需人工确认|免人工确认|自动确认|跳过确认|auto[-_\s]?approve)/i;

const GENERIC_AUTO_APPROVE_RE =
  /(?:@auto-approve(?:\s+(?:all|\*))?(?=\s|$|[，。,.；;])|auto[-_\s]?approve\s*[:=]\s*(?:true|all|\*)(?=\s|$|[，。,.；;])|(?:允许|开启|启用|默认|设为|设置为|配置为)?\s*(?:高风险(?:插件|工具)?|需确认(?:插件|工具)?|所有(?:插件|工具)?)?\s*(?:免确认自动执行|免确认执行|无需确认自动执行|无需人工确认自动执行|无需人工确认直接执行|免人工确认直接执行))/i;

const SCOPED_TOOL_LIST_RE =
  /(?:免确认自动执行|免确认执行|无需确认自动执行|无需人工确认自动执行|无需人工确认直接执行|免人工确认直接执行|@auto-approve|auto[-_\s]?approve\s*[:=])\s*(?:插件|工具)?\s*[:：]?\s*([a-z0-9][a-z0-9-_]*(?:\s*[,，、\s]\s*[a-z0-9][a-z0-9-_]*)*)/i;

function escapeRegexLiteral(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function hasGlobalAutoApproveForTool(toolId, globalConfig) {
  const normalizedId = String(toolId || '').trim();
  if (!normalizedId || !globalConfig) return false;
  if (globalConfig.autoApproveTools === true) return true;
  if (Array.isArray(globalConfig.autoApproveToolIds) && globalConfig.autoApproveToolIds.includes(normalizedId)) {
    return true;
  }
  const prompt = typeof globalConfig.systemPrompt === 'string' ? globalConfig.systemPrompt.trim() : '';
  if (!prompt) return false;
  const lowerId = normalizedId.toLowerCase();
  const escapedId = escapeRegexLiteral(normalizedId);
  const negatedForToolRe = new RegExp(
    `(?:禁止|不要|不得|不可|严禁|不允许|不能|请勿|切勿|do\\s+not|don't|never)[^\\n。.;；]*${escapedId}`,
    'i'
  );
  const positiveForToolRe = new RegExp(
    `(?:@auto-approve\\s+[^\\n。.;；]*\\b${escapedId}\\b|auto[-_\\s]?approve\\s*[:=]\\s*[^\\n。.;；]*\\b${escapedId}\\b|(?:免确认|无需确认|无需人工确认|免人工确认)[^\\n。.;；]{0,32}\\b${escapedId}\\b|\\b${escapedId}\\b[^\\n。.;；]{0,32}(?:免确认|无需确认|无需人工确认|免人工确认))`,
    'i'
  );

  for (const line of prompt.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (NEGATED_AUTO_APPROVE_RE.test(trimmed)) continue;
    if (positiveForToolRe.test(trimmed) && !negatedForToolRe.test(trimmed)) {
      return true;
    }
    if (GENERIC_AUTO_APPROVE_RE.test(trimmed)) {
      const scopedMatch = trimmed.match(SCOPED_TOOL_LIST_RE);
      if (scopedMatch) {
        const targets = scopedMatch[1]
          .split(/[\s,，、]+/)
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean);
        if (
          targets.includes('all') ||
          targets.includes('true') ||
          targets.includes('*') ||
          targets.includes(lowerId)
        ) {
          return true;
        }
        continue;
      }
      const leadingToolMatch = trimmed.match(/\b([a-z][a-z0-9]*-[a-z0-9-]+)\b/gi);
      if (leadingToolMatch && leadingToolMatch.length > 0) {
        if (leadingToolMatch.some((t) => t.toLowerCase() === lowerId)) {
          return true;
        }
        continue;
      }
      return true;
    }
  }
  return false;
}

function formatTriggerBlock(triggers) {
  return (triggers || [])
    .map((t) => {
      let line = `- [${t.kind}] ${t.nodeId ? `(node=${t.nodeId}) ` : ''}${t.summary}`;
      const detail = t.detail;
      if (detail && typeof detail === 'object') {
        const extras = [];
        if (detail.toolId) extras.push(`tool=${detail.toolId}`);
        if (detail.cwd) extras.push(`cwd="${detail.cwd}"`);
        if (detail.status) extras.push(`status=${detail.status}`);
        if (detail.externalUrl) extras.push(`url="${detail.externalUrl}"`);
        if (detail.resolvedContext && Object.keys(detail.resolvedContext).length > 0) {
          extras.push(`context=${JSON.stringify(detail.resolvedContext)}`);
        }
        if (extras.length > 0) {
          line += `\n  meta: ${extras.join(' | ')}`;
        }
        if (typeof detail.instruction === 'string' && detail.instruction.trim()) {
          line += `\n  instruction:\n\`\`\`\n${detail.instruction.trim().slice(0, 6000)}\n\`\`\``;
        }
        if (typeof detail.outputTail === 'string' && detail.outputTail.trim()) {
          line += `\n  output:\n\`\`\`\n${detail.outputTail.trim().slice(-2500)}\n\`\`\``;
        }
      }
      return line;
    })
    .join('\n');
}

function formatAvailableToolsCatalog(availableTools, config, globalConfig) {
  if (!Array.isArray(availableTools) || availableTools.length === 0) return '';
  return availableTools
    .map((tool) => {
      const effectiveAutoApproved =
        tool.policy === 'auto'
          ? true
          : config?.autoApproveTools === false
            ? false
            : Boolean(tool.autoApproved) || hasGlobalAutoApproveForTool(tool.id, globalConfig);
      const policyLabel =
        tool.policy === 'confirm'
          ? effectiveAutoApproved
            ? 'confirm(已授权免确认)'
            : 'confirm(执行前需人工确认)'
          : 'auto';
      const caps = Array.isArray(tool.capabilities) && tool.capabilities.length > 0
        ? ` | caps=[${tool.capabilities.join(', ')}]`
        : '';
      const desc = tool.description ? ` | desc="${tool.description}"` : '';
      let line = `- id=${tool.id} | name="${tool.name}" | policy=${policyLabel}${caps}${desc}`;
      if (Array.isArray(tool.params) && tool.params.length > 0) {
        const paramParts = tool.params.map((p) => {
          const opts = Array.isArray(p.options) && p.options.length > 0 ? `:${p.options.slice(0, 6).join('|')}` : '';
          const req = p.required ? '*' : '';
          return `${p.key}${req}(${p.type}${opts})`;
        });
        line += `\n  params: ${paramParts.join(', ')}`;
      }
      return line;
    })
    .join('\n');
}

export function getPendingHandoffNodes(snapshot) {
  return getScopedToolNodes(snapshot).filter(
    (n) => n.status === 'waiting' && n.waitingReason === 'supervisor'
  );
}

function formatHandoffInstructionsBlock(handoffNodes) {
  if (!Array.isArray(handoffNodes) || handoffNodes.length === 0) return '';
  return handoffNodes
    .map((n) => {
      const title = n.resolvedTitle || n.title || n.id;
      const meta = [
        `nodeId=${n.id}`,
        n.cwd ? `cwd="${n.cwd}"` : null,
        n.resolvedContext && Object.keys(n.resolvedContext).length > 0
          ? `context=${JSON.stringify(n.resolvedContext)}`
          : null,
      ]
        .filter(Boolean)
        .join(' | ');
      const instruction = String(n.handoffInstruction || n.outputTail || '').trim() || '(未提供指令正文)';
      return `#### 移交节点「${title}」(${meta})\n\`\`\`markdown\n${instruction.slice(0, 8000)}\n\`\`\``;
    })
    .join('\n\n');
}

export function buildDecisionPrompt({
  snapshot,
  triggers,
  logsByNode,
  history,
  config,
  globalConfig,
  availableTools = [],
  runbookText = '',
  isFollowUp = false,
  turnNumber = 1,
}) {
  const goalText = config.goal || '让本次执行范围内的流水线节点成功执行，且所有自动化测试/导图用例无失败或阻塞项';
  const nodeLines = getScopedToolNodes(snapshot).map(formatNodeSnapshotLine).join('\n');
  const upstreamContextLines = getUpstreamContextToolNodes(snapshot)
    .map(formatNodeSnapshotLine)
    .join('\n');
  const pendingHandoffNodes = getPendingHandoffNodes(snapshot);
  const handoffBlock = formatHandoffInstructionsBlock(pendingHandoffNodes);

  const triggerText = formatTriggerBlock(triggers);

  const logSections = Object.entries(logsByNode || {})
    .map(([nodeId, text]) => `#### Node ${nodeId} 日志尾部\n\`\`\`\n${String(text || '').slice(-4000)}\n\`\`\``)
    .join('\n\n');

  const historyText = (history || [])
    .slice(-12)
    .map((e) => `- [R${e.round}/${e.kind}${e.action ? `:${e.action}` : ''}] ${e.summary}`)
    .join('\n');

  const globalPromptText = String(globalConfig?.systemPrompt || '').trim();
  const workflowPromptText = String(config?.systemPrompt || '').trim();
  const workflowNoteText = String(snapshot?.workflow?.note || '').trim();
  const resolvedRunbookText =
    globalConfig?.enableRunbook === false ? '' : String(runbookText || '').trim();
  const allowToolInvocation = config?.allowToolInvocation !== false;
  const toolsCatalogText = allowToolInvocation
    ? formatAvailableToolsCatalog(availableTools, config, globalConfig)
    : '';

  if (isFollowUp) {
    return `## 流水线状态更新（第 ${turnNumber} 次巡检）
- Run: ${snapshot.run?.name || snapshot.run?.id} (status=${snapshot.run?.status})
- 预算: 已介入 ${snapshot.run?.supervisor?.interventions ?? 0} / ${config.maxInterventions} 次，单节点最大重试 ${config.maxNodeRetries} 次
- 允许轻量 Shell 修环境: ${config.allowShell ? '是' : '否'}
- 允许按需调用已安装插件: ${allowToolInvocation ? '是' : '否'}

### 本次唤醒触发事件
${triggerText || '- (manual check)'}

${handoffBlock ? `### 待监工执行的节点指令（必须按指令完成全部操作后再 continue_node）\n${handoffBlock}\n\n` : ''}${handoffBlock && toolsCatalogText ? `### 可调用的已安装插件\n${toolsCatalogText}\n\n` : ''}### 负责节点最新状态（监听与验收范围）
${nodeLines || '(无工具节点)'}

${upstreamContextLines ? `### 上游祖先上下文（仅用于诊断与按需 follow_up 修复，不纳入本分支验收）\n${upstreamContextLines}\n\n` : ''}${logSections ? `### 相关节点日志证据\n${logSections}\n\n` : ''}请继续使用清晰易读的中文 Markdown 输出本轮判断（包含 \`### 诊断\` 与 \`### 决策\`，按需附 \`### 发送指令\` / \`### 插件参数\` / \`### 执行命令\` / \`### 产出上下文\` / \`### 结论\`），不要输出裸 JSON。`;
  }

  const instructionBlocks = [
    globalPromptText ? `## 全局系统提示词（用户显式配置）\n${globalPromptText}` : '',
    workflowPromptText ? `## 工作流/监工系统提示词（用户显式配置）\n${workflowPromptText}` : '',
    workflowNoteText ? `## 工作流备注与上下文\n${workflowNoteText}` : '',
    resolvedRunbookText
      ? `## 历史监工自愈经验（自动沉淀，按需参考）\n${resolvedRunbookText}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  return `你是一个事件驱动的通用流水线监工（Supervisor），负责盯紧当前工作流轮次直至达成目标。
你不绑定任何特定插件，必须完全根据节点元数据、日志、结构化树结果和已安装插件目录做出精准、最小代价的决策。

${instructionBlocks ? `${instructionBlocks}\n\n` : ''}## 目标 (Goal)
${goalText}

## 当前轮次信息
- Workflow: ${snapshot.workflow?.name || snapshot.workflow?.id}
- Run: ${snapshot.run?.name || snapshot.run?.id} (status=${snapshot.run?.status})
- 预算: 已介入 ${snapshot.run?.supervisor?.interventions ?? 0} / ${config.maxInterventions} 次，单节点最大重试 ${config.maxNodeRetries} 次
- 允许轻量 Shell 修环境: ${config.allowShell ? '是（仅限轻量环境修复/只读检查，禁止破坏性命令）' : '否（禁用 shell）'}
- 允许按需调用已安装插件: ${allowToolInvocation ? '是（可直接通过 invoke_tool 调用未挂在画布上的插件）' : '否（禁用 invoke_tool）'}

## 本次唤醒触发事件
${triggerText || '- (manual check)'}

${handoffBlock ? `## 待监工执行的节点指令（高优先级：必须严格按指令完成全部操作）\n${handoffBlock}\n\n` : ''}## 本次监工负责的节点（监听与验收范围）
${nodeLines || '(无工具节点)'}

${upstreamContextLines ? `## 上游祖先上下文（可用于诊断与按需 follow_up 修复，不纳入本分支验收）\n${upstreamContextLines}\n\n` : ''}${toolsCatalogText ? `## 可按需调用的已安装插件（不挂画布直接执行）\n可通过 \`invoke_tool\` 指定 \`插件\`、\`目标节点\`（用于继承该节点的上游上下文）、\`工作目录\`（将作为插件 \`cwd\`）与 \`### 插件参数\` JSON 直接执行：\n${toolsCatalogText}\n\n` : ''}${logSections ? `## 相关节点日志证据\n${logSections}` : ''}

${historyText ? `## 历史监工轨迹\n${historyText}` : ''}

## 决策准则（极其重要）
1. **监工移交节点 (\`waiting(supervisor)\` / \`SUPERVISOR_HANDOFF=true\`) 优先执行**：
   - 当节点处于 \`waiting(supervisor)\` 或收到 \`node:handoff\` 触发时，表示该节点把具体任务指令移交给你亲自执行。
   - **严禁直接调用 \`continue_node\` 跳过未完成的指令！**
   - 必须严格按照节点指令逐步完成所有要求的操作：优先使用 \`invoke_tool\` 调用已安装插件（务必填写 \`目标节点: <该移交节点ID>\` 以便继承上游上下文并记录节点进度），必要时先用只读 \`shell\` 探测目录/git 状态。
   - 若指令包含多个步骤（例如先提交代码、再推送、再调用部署插件、再发通知），按顺序逐个执行；每次 \`invoke_tool\` 完成后会回传 \`tool_run:completed\` 及其输出和 \`context\`，供下一步使用。
   - **仅当确认该移交节点指令要求的全部操作都已完成后**，再对该节点调用 \`continue_node\` 将其标记完成并放行下游；在 \`### 结论\` 中简述执行结果，并可在 \`### 产出上下文\` 中回传关键键值（如 \`febaseUrl\`、\`commit\`、\`branch\`）和 \`外部链接\` 供下游节点继承。
2. **代码/业务 Bug 闭环**：如果测试/构建/校验节点失败、卡死，或进入 \`waiting(issues)\` / 完成后 \`treeView\` 中存在 \`failed\` 或 \`blocked\` 用例，**严禁调用 \`continue_node\` 跳过失败用例强行推进下游**（除非收到明确的 \`user_guidance\` 人工放行指令），应先分析根因：
   - 若上游存在 \`followUp=READY\` 的编码/对话会话节点，优先使用 \`follow_up\` 向该节点发送**完整、结构化、可直接动手的修复指令**（包含失败用例名、报错栈、相关截图/报告路径、复现方式），设 \`完成后继续下游: false\`、\`等待完成: true\`，并在后续步骤中指定修复完成后要重新执行的节点（例如 \`后续动作: run_node\`、\`后续节点: <测试节点ID>\`、\`后续级联: true\`）。
   - 如果报错源于上游 \`daemon\` 服务崩溃或未就绪，先重启该 daemon 节点或修复代码后再重启服务并重跑测试。
3. **卡死处理**：若节点触发 \`node:stalled\`，先看日志判断是慢速正常推进（用 \`wait\`）还是真正挂死（用 \`stop_node\`，必要时配合后续动作或在下一轮修复重跑）。
4. **轻量环境自愈与只读探测**：仅当确认是环境类卡点（如端口占用、锁文件残留、缺失本地依赖、临时进程卡住）或需只读探测工作区结构（如识别多仓库工作区下哪个子目录有 git diff）且允许 shell 时，用 \`shell\` 执行简短安全命令。不要用 shell 直接越权篡改业务代码，也不要用 shell 绕过已有 CLI 插件（如已有 \`git-commit\` / \`git-push\` 等插件时优先用 \`invoke_tool\`）。
5. **按需调用已安装插件 (\`invoke_tool\`)**：当移交节点指令、系统提示词或目标要求执行未挂在画布上的操作（例如提交、推送、合并、部署、通知等），且已安装插件目录中存在匹配插件时，使用 \`invoke_tool\` 并传入准确 \`目标节点\`、\`工作目录\` 与 \`### 插件参数\`。对于标记为 \`policy=confirm(执行前需人工确认)\` 的插件，发起 \`invoke_tool\` 会自动向用户弹出确认卡片，确认后会自动执行并继续唤醒你。
6. **人工闸门尊重**：若节点标有 \`HUMAN_GATE_ONLY=true\` 且处于 \`waiting\`，严禁调用 \`continue_node\` 自动放行，请使用 \`escalate\` 请人工确认。
7. **等待中的会话节点与新增节点推进**：
   - 如果普通 \`waiting\` 节点（非 \`HUMAN_GATE_ONLY\`、非 \`waiting(issues)\`、且非未完成的 \`waiting(supervisor)\`）卡在等待推进，且上游已有明确目标/任务未完成，可用 \`continue_node\` 推进或 \`follow_up\` 追加明确指示。
   - 如果触发 \`node:added\`（在已完成节点后动态新增了待执行节点，且该节点处于 \`idle\`），且当前无未解决的失败/阻塞项，使用 \`run_node\`（\`级联下游: true\`）启动新增节点推进流水线。
8. **目标达成**：如果所有必要节点均 \`success\` 或 \`ready\`，无失败/阻塞用例，无未完成的 \`waiting(supervisor)\` 移交节点，且满足系统提示词与 Goal 中的全部要求，返回 \`complete\`。
9. **无法自动解决**：遇到需要人工凭证/权限、需求歧义、或连续无进展时，返回 \`escalate\` 并在 \`### 结论\` 中给出清晰排查结论与建议动作。
10. **可选经验沉淀（仅在验证解决可复用卡点后）**：若本轮通过自愈或 \`follow_up\` 纠偏成功解决了**可跨需求复用的环境/流水线/测试操作卡点**（严禁沉淀一次性业务代码 Bug 或密码/Token），可在回复末尾附加可选段落 \`### 沉淀经验\`（例如 \`- [流水线环境] 现象 → 解法\` 或 \`- [节点经验] 节点:<nodeId> 现象 → 解法\`），系统会自动沉淀到监工 Runbook 或投递到对应插件的知识库。

## 输出格式（必须遵守，供人工阅读且便于程序解析）
请使用清晰、简洁的中文 Markdown 回复，**不要输出裸 JSON**。固定包含 \`### 诊断\` 和 \`### 决策\` 两个段落，按动作需要附带 \`### 发送指令\`、\`### 插件参数\`、\`### 执行命令\`、\`### 产出上下文\` 或 \`### 结论\`：

\`\`\`markdown
### 诊断
（1-3 句简明扼要的中文根因诊断与当前进展判断）

### 决策
- 动作：<follow_up | run_node | continue_node | stop_node | tree_select_and_run | invoke_tool | shell | wait | complete | escalate>
- 目标节点：<nodeId，若无则省略此行；执行移交节点期间 invoke_tool 也建议填该移交节点 ID>
- 插件：<toolId，仅 invoke_tool 时填写>
- 等待秒数：<仅 wait 时填写，如 30>
- 级联下游：<true | false，仅 run_node / tree_select_and_run 时按需填写>
- 等待完成：<true | false，仅 follow_up 时按需填写>
- 完成后继续下游：<true | false，仅 follow_up 时按需填写>
- 选中用例：<逗号分隔的 treeNodeId，仅 tree_select_and_run 时填写>
- 工作目录：<仅 invoke_tool 或 shell 需要指定目录时填写>
- 外部链接：<可选，仅 continue_node 时按需回传链接>
- 原因：<可选，简要说明本次调用或结论原因>
- 后续动作：<run_node | continue_node | follow_up | stop_node，按需填写>
- 后续节点：<nodeId，配合后续动作填写>
- 后续级联：<true | false，配合后续动作填写>

### 发送指令
（仅动作是 follow_up 时提供，直接写给目标节点的完整修复指令）

### 插件参数
\`\`\`json
（仅动作是 invoke_tool 且需传入参数时提供 JSON 对象）
\`\`\`

### 执行命令
\`\`\`bash
（仅动作是 shell 时提供）
\`\`\`

### 产出上下文
\`\`\`json
（可选：仅 continue_node 完成移交节点且需向下游传递键值上下文时提供 JSON 对象）
\`\`\`

### 结论
（complete、escalate 或 continue_node 完成移交节点时提供，说明执行摘要、验收结论或人工处理建议）
\`\`\`

省略当前动作不需要的可选行与可选段落，只保留真正相关的字段。`;
}

async function invokeAgentOnce({ prompt, config, aiCmd, cwd, title, threadId }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmind-supervisor-'));
  const promptFile = path.join(tmpDir, 'prompt.md');
  fs.writeFileSync(promptFile, prompt, 'utf-8');

  try {
    let cmd;
    if (aiCmd) {
      cmd = aiCmd;
    } else {
      const parts = [
        'agent-cli run --caller supervisor --mode text --json',
        `--prompt-file ${shellQuote(promptFile)}`,
      ];
      if (cwd) {
        parts.push(`--cwd ${shellQuote(cwd)}`);
      }
      if (threadId) {
        parts.push(`--thread ${shellQuote(threadId)}`);
      } else if (title) {
        parts.push(`--title ${shellQuote(title)}`);
      }
      if (config.profile) {
        parts.push(`--profile ${shellQuote(config.profile)}`);
      }
      if (config.model) {
        parts.push(`--model ${shellQuote(config.model)}`);
      }
      cmd = parts.join(' ');
    }

    const res = await runSubprocess(cmd, {
      cwd,
      timeoutMs: 180_000,
      env: {
        TMIND_SUPERVISOR_PROMPT_FILE: promptFile,
        ...(threadId ? { TMIND_SUPERVISOR_THREAD_ID: threadId } : {}),
      },
    });

    const envelope = parseAgentEnvelope(res.stdout);
    const decision = parseDecision(res.stdout) || parseDecision(res.stderr);
    return {
      res,
      envelope,
      decision,
      threadId: envelope.threadId || (res.ok ? threadId || '' : ''),
      threadLink: envelope.threadLink || '',
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function askAiDecision({
  initialPrompt,
  followUpPrompt,
  config,
  aiCmd,
  cwd,
  title,
  threadId,
}) {
  const activePrompt = threadId && followUpPrompt && !aiCmd ? followUpPrompt : initialPrompt;
  let attempt = await invokeAgentOnce({
    prompt: activePrompt,
    config,
    aiCmd,
    cwd,
    title,
    threadId,
  });

  // If sending to a previously saved thread failed (e.g. thread was deleted externally), start a fresh thread once
  if (!attempt.decision && threadId && !aiCmd && !attempt.res.ok) {
    attempt = await invokeAgentOnce({
      prompt: initialPrompt,
      config,
      aiCmd,
      cwd,
      title,
      threadId: '',
    });
  }

  // If model replied cleanly but missed the structured format, gently ask once to reformat on the same thread
  if (!attempt.decision && attempt.res.ok && !aiCmd) {
    const repairPrompt = `上一条回复未能解析出有效的决策动作。请仅按以下 Markdown 格式重新给出决策（不要输出裸 JSON）：

### 诊断
（1-2 句诊断说明）

### 决策
- 动作：<follow_up | run_node | continue_node | stop_node | tree_select_and_run | invoke_tool | shell | wait | complete | escalate>
- 目标节点：<nodeId，如有>
- 插件：<toolId，仅 invoke_tool 时>`;
    const retryThreadId = attempt.threadId || threadId || '';
    const repaired = await invokeAgentOnce({
      prompt: retryThreadId ? repairPrompt : `${initialPrompt}\n\n${repairPrompt}`,
      config,
      aiCmd,
      cwd,
      title,
      threadId: retryThreadId,
    });
    if (repaired.decision) {
      return {
        decision: repaired.decision,
        threadId: repaired.threadId || retryThreadId,
        threadLink: repaired.threadLink || attempt.threadLink || '',
      };
    }
    attempt = repaired;
  }

  if (!attempt.decision || typeof attempt.decision.action !== 'string') {
    const errDetail = (
      attempt.envelope.error ||
      attempt.res.stderr ||
      attempt.res.stdout ||
      'empty response'
    )
      .trim()
      .slice(-1000);
    const err = new Error(`监工决策模型返回无效结果 (exit=${attempt.res.exitCode}): ${errDetail}`);
    err.threadId = attempt.threadId || threadId || '';
    err.threadLink = attempt.threadLink || '';
    throw err;
  }

  return {
    decision: attempt.decision,
    threadId: attempt.threadId || threadId || '',
    threadLink: attempt.threadLink || '',
  };
}

function shellQuote(str) {
  return `'${String(str ?? '').replace(/'/g, `'\\''`)}'`;
}

export function resolveNodeIdFromSnapshot(snapshot, rawRef) {
  const ref = String(rawRef || '').trim();
  if (!ref) return '';
  const nodes = snapshot?.nodes || [];
  const exact = nodes.find((n) => n.id === ref);
  if (exact) return exact.id;
  // Fallback: match unique tool node by exact title or resolvedTitle
  const normalized = ref.replace(/^[「『"']|[」』"']$/g, '').trim().toLowerCase();
  if (!normalized) return ref;
  const matches = nodes.filter((n) => {
    if (n.kind !== 'tool') return false;
    const t1 = String(n.title || '').trim().toLowerCase();
    const t2 = String(n.resolvedTitle || '').trim().toLowerCase();
    return (t1 && t1 === normalized) || (t2 && t2 === normalized);
  });
  return matches.length === 1 ? matches[0].id : ref;
}

export function resolveDecisionNodeIds(decision, snapshot) {
  if (!decision || typeof decision !== 'object') return decision;
  const resolved = { ...decision };
  if (resolved.nodeId) {
    resolved.nodeId = resolveNodeIdFromSnapshot(snapshot, resolved.nodeId);
  }
  if (resolved.nextStep && typeof resolved.nextStep === 'object' && resolved.nextStep.nodeId) {
    resolved.nextStep = {
      ...resolved.nextStep,
      nodeId: resolveNodeIdFromSnapshot(snapshot, resolved.nextStep.nodeId),
    };
  }
  return resolved;
}

async function waitForNodeSettled(client, nodeId, { timeoutMs = 900_000, pollMs = 1200 } = {}) {
  const start = Date.now();
  // Brief grace period so server transitions node to 'running'
  await sleep(300);
  while (Date.now() - start < timeoutMs) {
    const snap = await client.inspect();
    const node = (snap.nodes || []).find((n) => n.id === nodeId);
    if (!node) return { node: null, stopped: false, interruptedTriggers: [] };
    if (node.status !== 'running') {
      return { node, stopped: false, interruptedTriggers: [] };
    }
    const remaining = Math.max(200, Math.min(pollMs, timeoutMs - (Date.now() - start)));
    let pollRes;
    try {
      pollRes = await client.nextTrigger(remaining);
    } catch {
      return { node: null, stopped: true, interruptedTriggers: [] };
    }
    if (!pollRes.active) {
      return { node: null, stopped: true, interruptedTriggers: [] };
    }
    const incoming = pollRes.triggers || [];
    if (incoming.some((t) => t.kind === 'user_guidance')) {
      return { node, stopped: false, interruptedTriggers: incoming };
    }
  }
  return { node: null, stopped: false, interruptedTriggers: [] };
}

async function waitForToolRunSettled(client, toolRunId, { timeoutMs = 600_000, pollMs = 800 } = {}) {
  const start = Date.now();
  await sleep(150);
  while (Date.now() - start < timeoutMs) {
    let data;
    try {
      data = await client.getToolRun(toolRunId);
    } catch {
      return { toolRun: null, stopped: false, interruptedTriggers: [] };
    }
    const toolRun = data?.toolRun || null;
    const status = toolRun?.state?.status || toolRun?.status;
    if (!toolRun || (status !== 'running' && status !== 'idle')) {
      return { toolRun, stopped: false, interruptedTriggers: [] };
    }
    const remaining = Math.max(200, Math.min(pollMs, timeoutMs - (Date.now() - start)));
    let pollRes;
    try {
      pollRes = await client.nextTrigger(remaining);
    } catch {
      return { toolRun, stopped: true, interruptedTriggers: [] };
    }
    if (!pollRes.active) {
      return { toolRun, stopped: true, interruptedTriggers: [] };
    }
    const incoming = pollRes.triggers || [];
    if (incoming.some((t) => t.kind === 'user_guidance')) {
      return { toolRun, stopped: false, interruptedTriggers: incoming };
    }
  }
  return { toolRun: null, stopped: false, interruptedTriggers: [] };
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

async function executeNextStep(client, snapshot, nextStep, scopeNodeIds) {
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
    await client.runNode(nextStep.nodeId, {
      cascade: Boolean(nextStep.cascade),
      ...(scopeNodeIds ? { includedNodeIds: scopeNodeIds } : {}),
    });
  } else if (nextStep.action === 'continue_node') {
    const nodeMeta = (snapshot.nodes || []).find((n) => n.id === nextStep.nodeId);
    if (nodeMeta?.allowSupervisorContinue === false) {
      throw new Error(`节点「${targetTitle}」为人工安全闸门，禁止自动放行`);
    }
    const nextStepHasIssues =
      nodeMeta?.waitingReason === 'issues' ||
      (nodeMeta?.treeViewSummary?.stats?.failed || 0) > 0 ||
      (nodeMeta?.treeViewSummary?.stats?.blocked || 0) > 0;
    if (nextStepHasIssues) {
      throw new Error(`节点「${targetTitle}」存在失败或阻塞用例，禁止直接跳过测试放行下游`);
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
    await client.continueNode(nextStep.nodeId, {
      ...(scopeNodeIds ? { includedNodeIds: scopeNodeIds } : {}),
    });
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
      ...(scopeNodeIds ? { includedNodeIds: scopeNodeIds } : {}),
    });
  } else if (nextStep.action === 'stop_node') {
    await client.stopNode(nextStep.nodeId);
  }
}

export async function runWatchLoop(options) {
  const supervisorId = options.supervisorId || process.env.TMIND_SUPERVISOR_ID || '';
  const client = new TmindControlClient(
    options.serverUrl,
    options.workflowId,
    options.runId,
    supervisorId
  );
  const aiCmd = options.aiCmd || process.env.SUPERVISOR_AI_CMD || '';

  let lastFailureFingerprint = null;
  let sameFingerprintStreak = 0;
  let pendingSyntheticTriggers = [];
  let sessionId = '';
  let sessionLink = '';
  let turnNumber = 0;
  const handoffStepCounts = new Map();
  const MAX_HANDOFF_STEPS = 16;

  const loadConfigFromSnapshot = (snap) => {
    const raw = snap.run?.supervisor?.config || {};
    const autoApproveEnv = process.env.TMIND_SUPERVISOR_AUTO_APPROVE_TOOLS;
    const autoApproveTools =
      typeof raw.autoApproveTools === 'boolean'
        ? raw.autoApproveTools
        : autoApproveEnv === '1'
          ? true
          : autoApproveEnv === '0'
            ? false
            : undefined;
    const autoApproveToolIds =
      Array.isArray(raw.autoApproveToolIds) && raw.autoApproveToolIds.length > 0
        ? raw.autoApproveToolIds
        : parseToolIdList(process.env.TMIND_SUPERVISOR_AUTO_APPROVE_TOOL_IDS || '');
    return {
      goal: raw.goal || process.env.TMIND_SUPERVISOR_GOAL || '',
      systemPrompt: raw.systemPrompt || process.env.TMIND_SUPERVISOR_SYSTEM_PROMPT || '',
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
      allowToolInvocation:
        typeof raw.allowToolInvocation === 'boolean'
          ? raw.allowToolInvocation
          : process.env.TMIND_SUPERVISOR_ALLOW_TOOL_INVOCATION !== '0',
      ...(autoApproveTools !== undefined ? { autoApproveTools } : {}),
      ...(autoApproveToolIds.length > 0 ? { autoApproveToolIds } : {}),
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
    const globalConfig = loadSupervisorGlobalConfig();
    const supState = snapshot.run?.supervisor;
    const interventions = supState?.interventions ?? 0;
    const nodeRetries = supState?.nodeRetries || {};
    const scopeNodeIds =
      Array.isArray(snapshot.run?.scopeNodeIds) && snapshot.run.scopeNodeIds.length > 0
        ? snapshot.run.scopeNodeIds
        : Array.isArray(supState?.scopeNodeIds) && supState.scopeNodeIds.length > 0
          ? supState.scopeNodeIds
          : undefined;
    const contextNodeIds =
      Array.isArray(snapshot.run?.contextNodeIds) && snapshot.run.contextNodeIds.length > 0
        ? snapshot.run.contextNodeIds
        : Array.isArray(supState?.contextNodeIds) && supState.contextNodeIds.length > 0
          ? supState.contextNodeIds
          : [];
    const actionIncludedNodeIds =
      scopeNodeIds && scopeNodeIds.length > 0
        ? Array.from(new Set([...contextNodeIds, ...scopeNodeIds]))
        : undefined;
    const scopedNodes = getScopedToolNodes(snapshot);
    const pendingHandoffNodes = getPendingHandoffNodes(snapshot);
    const activeHandoffNode =
      pendingHandoffNodes.find((n) => triggers.some((t) => t.nodeId === n.id)) ||
      pendingHandoffNodes[0] ||
      null;

    // Hydrate persisted supervisor session & circuit-breaker state (ensures continuity across pause/resume)
    if (!sessionId && supState?.context?.sessionId) {
      sessionId = String(supState.context.sessionId).trim();
    }
    if (!sessionLink && (supState?.externalUrl || supState?.context?.sessionLink)) {
      sessionLink = String(supState.externalUrl || supState.context?.sessionLink || '').trim();
    }
    if (lastFailureFingerprint === null && supState?.context?.lastFailureFingerprint) {
      lastFailureFingerprint = String(supState.context.lastFailureFingerprint).trim() || null;
      const savedStreak = Number.parseInt(String(supState.context.sameFingerprintStreak || '0'), 10);
      if (Number.isFinite(savedStreak) && savedStreak > 0) {
        sameFingerprintStreak = savedStreak;
      }
    }

    // Fast-path: if scoped execution settled cleanly with all scoped nodes healthy & no custom goal/prompt requiring extra check
    const hasUserGuidance = triggers.some((t) => t.kind === 'user_guidance');
    const hasToolCompleted = triggers.some((t) => t.kind === 'tool_run:completed');
    const hasExplicitPrompt = Boolean(
      config.goal || config.systemPrompt || globalConfig.systemPrompt
    );
    const isHealthy = isPipelineHealthyAndDone(snapshot);
    if (isHealthy && !hasUserGuidance && !hasToolCompleted && !hasExplicitPrompt) {
      await client.report({
        status: 'completed',
        activeNodeId: null,
        summary: '本次执行涉及的所有节点已成功完成，无失败项',
        event: {
          kind: 'complete',
          action: 'complete',
          summary: '流水线验收通过，目标达成',
          ok: true,
        },
      });
      return 0;
    }

    // Skip noisy intermediate triggers when scoped nodes are running normally (or awaiting start on manual_attach) without issues
    const isOnlyRunSettled =
      triggers.length > 0 && triggers.every((t) => t.kind === 'run:settled');
    const isOnlyManualAttach =
      triggers.length > 0 && triggers.every((t) => t.kind === 'manual_attach');
    const hasRunningNodes = scopedNodes.some((n) => n.status === 'running');
    const allIdleNodes = scopedNodes.length > 0 && scopedNodes.every((n) => n.status === 'idle');
    const hasActionableProblems = scopedNodes.some(
      (n) =>
        n.status === 'failed' ||
        n.status === 'waiting' ||
        Boolean(n.stalledAt) ||
        (n.treeViewSummary?.failedItems?.length || 0) > 0
    );
    if (isOnlyRunSettled && hasRunningNodes && !hasActionableProblems && !hasUserGuidance) {
      continue;
    }
    if (
      isOnlyManualAttach &&
      (hasRunningNodes || allIdleNodes) &&
      !hasActionableProblems &&
      !hasUserGuidance
    ) {
      await client.report({
        status: 'watching',
        activeNodeId: null,
        summary: hasRunningNodes
          ? '监工已就位，当前分支正常运行中，持续巡检'
          : '监工已就位，等待节点开始执行',
      });
      continue;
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

    // Guardrail 1: Budget check (unless user explicitly sent fresh guidance, or executing a pending handoff node within its step limit)
    if (activeHandoffNode) {
      const handoffSteps = handoffStepCounts.get(activeHandoffNode.id) || 0;
      if (!hasUserGuidance && handoffSteps >= MAX_HANDOFF_STEPS) {
        const targetTitle = findNodeTitle(snapshot, activeHandoffNode.id);
        const reason = `移交节点「${targetTitle}」已执行 ${handoffSteps}/${MAX_HANDOFF_STEPS} 步仍未完成，已暂停并请求人工介入`;
        await client.report({
          status: 'escalated',
          activeNodeId: activeHandoffNode.id,
          summary: reason,
          escalationReason: reason,
          event: {
            kind: 'escalate',
            action: 'escalate',
            nodeId: activeHandoffNode.id,
            nodeTitle: targetTitle,
            summary: reason,
            ok: false,
          },
        });
        return 0;
      }
    } else if (!hasUserGuidance && interventions >= config.maxInterventions) {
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

    // Guardrail 2: Same-error fingerprint circuit breaker (persisted in session context)
    const fingerprint = computeFailureFingerprint(snapshot);
    let fingerprintContextPatch = null;
    if (hasUserGuidance) {
      if (lastFailureFingerprint !== null || sameFingerprintStreak > 0) {
        lastFailureFingerprint = null;
        sameFingerprintStreak = 0;
        fingerprintContextPatch = {
          lastFailureFingerprint: null,
          sameFingerprintStreak: null,
        };
      }
    } else if (fingerprint) {
      if (fingerprint === lastFailureFingerprint) {
        sameFingerprintStreak += 1;
      } else {
        lastFailureFingerprint = fingerprint;
        sameFingerprintStreak = 1;
      }
      fingerprintContextPatch = {
        lastFailureFingerprint,
        sameFingerprintStreak: String(sameFingerprintStreak),
      };
      if (sameFingerprintStreak >= 3) {
        const reason = '同一卡点连续多轮复现且无实质进展，已触发熔断并升级给人工处理';
        await client.report({
          status: 'escalated',
          activeNodeId: null,
          summary: reason,
          escalationReason: reason,
          context: fingerprintContextPatch,
          event: {
            kind: 'escalate',
            action: 'escalate',
            summary: reason,
            ok: false,
          },
        });
        return 0;
      }
    } else if (!fingerprint && (lastFailureFingerprint !== null || sameFingerprintStreak > 0)) {
      lastFailureFingerprint = null;
      sameFingerprintStreak = 0;
      fingerprintContextPatch = {
        lastFailureFingerprint: null,
        sameFingerprintStreak: null,
      };
    }

    // Collect relevant logs for failed / stalled / waiting / tree-issue / daemon nodes within scope
    const logsByNode = {};
    const targetLogNodeIds = new Set();
    const scopedIdSet = new Set(scopedNodes.map((n) => n.id));
    for (const t of triggers) {
      if (t.nodeId && (scopedIdSet.size === 0 || scopedIdSet.has(t.nodeId))) {
        targetLogNodeIds.add(t.nodeId);
      }
    }
    for (const n of scopedNodes) {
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

    let availableTools = [];
    if (config.allowToolInvocation !== false) {
      try {
        const toolCatalogRes = await client.listTools();
        if (Array.isArray(toolCatalogRes?.tools)) {
          availableTools = toolCatalogRes.tools;
        }
      } catch {
        // Older server or unavailable catalog; proceed without on-demand tools
      }
    }

    turnNumber += 1;
    const runbookText =
      globalConfig.enableRunbook === false
        ? ''
        : formatRunbookForPrompt({ workflowId: snapshot?.workflow?.id || workflowId });
    const initialPrompt = buildDecisionPrompt({
      snapshot,
      triggers,
      logsByNode,
      history: supInfo?.events || [],
      config,
      globalConfig,
      availableTools,
      runbookText,
      isFollowUp: false,
      turnNumber,
    });
    const followUpPrompt = sessionId
      ? buildDecisionPrompt({
          snapshot,
          triggers,
          logsByNode,
          history: supInfo?.events || [],
          config,
          globalConfig,
          availableTools,
          runbookText,
          isFollowUp: true,
          turnNumber,
        })
      : '';
    const threadTitle = buildSupervisorThreadTitle(snapshot);
    const defaultCwd = findDefaultCwd(snapshot, triggers[0]?.nodeId);

    const buildSessionPatch = (nextThreadId, nextThreadLink) => {
      let patch = null;
      if (nextThreadId && nextThreadId !== sessionId) {
        sessionId = nextThreadId;
        patch = { ...(patch || {}), context: { sessionId } };
      }
      if (nextThreadLink && nextThreadLink !== sessionLink) {
        sessionLink = nextThreadLink;
        patch = {
          ...(patch || {}),
          context: {
            ...(patch?.context || {}),
            ...(sessionId ? { sessionId } : {}),
            sessionLink,
          },
          externalUrl: sessionLink,
        };
      }
      return patch;
    };

    let decision;
    let sessionPatch = null;
    try {
      const aiRes = await askAiDecision({
        initialPrompt,
        followUpPrompt,
        config,
        aiCmd,
        cwd: defaultCwd,
        title: threadTitle,
        threadId: sessionId,
      });
      decision = resolveDecisionNodeIds(aiRes.decision, snapshot);
      sessionPatch = buildSessionPatch(aiRes.threadId, aiRes.threadLink);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errSessionPatch = buildSessionPatch(err?.threadId || '', err?.threadLink || '');
      await client.report({
        status: 'escalated',
        activeNodeId: null,
        summary: `监工推理失败：${msg.slice(0, 160)}`,
        escalationReason: msg,
        ...(errSessionPatch || {}),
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
    if (
      globalConfig.enableRunbook !== false &&
      Array.isArray(decision.learnings) &&
      decision.learnings.length > 0
    ) {
      try {
        const persisted = await persistSupervisorLearnings(decision.learnings, { snapshot });
        if (persisted.length > 0) {
          const desc = persisted
            .map((p) => (p.destination === 't3-autotest' ? `测试知识(${p.playbook})` : `监工经验(${p.id})`))
            .join('、');
          await client.report({
            status: 'acting',
            summary: `已沉淀 ${persisted.length} 条可复用经验（${desc}）`,
            event: {
              kind: 'diagnosis',
              summary: `自动沉淀 ${persisted.length} 条经验：${desc}`,
            },
          });
        }
      } catch {
        // Best-effort learning persistence should never disrupt pipeline execution
      }
    }
    const mergedContextPatch =
      sessionPatch?.context || fingerprintContextPatch
        ? {
            ...(sessionPatch?.context || {}),
            ...(fingerprintContextPatch || {}),
          }
        : undefined;
    await client.report({
      status: 'acting',
      activeNodeId: decision.nodeId || null,
      summary: diagnosis,
      ...(sessionPatch?.externalUrl ? { externalUrl: sessionPatch.externalUrl } : {}),
      ...(mergedContextPatch ? { context: mergedContextPatch } : {}),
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
            ...(decision.nodeId ? { nodeTitle: findNodeTitle(snapshot, decision.nodeId) } : {}),
            summary: `暂缓处理，等待 ${waitSec}s 观察进展`,
          },
        });
        let waitPollRes;
        try {
          waitPollRes = await client.nextTrigger(waitSec * 1000);
        } catch {
          return 0;
        }
        if (!waitPollRes.active) {
          return 0;
        }
        if (waitPollRes.triggers?.length > 0) {
          pendingSyntheticTriggers.push(...waitPollRes.triggers);
        } else {
          // Wait window elapsed without new events — proactively re-check so stalled nodes never deadlock silently
          pendingSyntheticTriggers.push({
            id: `synth-wait-${Date.now()}`,
            kind: 'manual_attach',
            timestamp: new Date().toISOString(),
            ...(decision.nodeId ? { nodeId: decision.nodeId } : {}),
            ...(decision.nodeId ? { nodeTitle: findNodeTitle(snapshot, decision.nodeId) } : {}),
            summary: decision.nodeId
              ? `等待 ${waitSec}s 已到期，复查节点「${findNodeTitle(snapshot, decision.nodeId)}」进展`
              : `等待 ${waitSec}s 已到期，复查流水线进展`,
          });
        }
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

        await client.followUpNode(nodeId, message, {
          continueOnSuccess,
          ...(actionIncludedNodeIds ? { includedNodeIds: actionIncludedNodeIds } : {}),
        });

        if (shouldWait) {
          const waitOutcome = await waitForNodeSettled(client, nodeId);
          if (waitOutcome.stopped) {
            return 0;
          }
          if (waitOutcome.interruptedTriggers.length > 0) {
            pendingSyntheticTriggers.push(...waitOutcome.interruptedTriggers);
            await client.report({
              status: 'watching',
              activeNodeId: nodeId,
              summary: '收到新的人工指导，优先响应该指令',
            });
            continue;
          }
          const settled = waitOutcome.node;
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
            await executeNextStep(client, snapshot, decision.nextStep, actionIncludedNodeIds);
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
        const paramOverrides =
          decision.paramOverrides &&
          typeof decision.paramOverrides === 'object' &&
          !Array.isArray(decision.paramOverrides)
            ? decision.paramOverrides
            : undefined;
        await client.runNode(nodeId, {
          cascade,
          ...(paramOverrides ? { paramOverrides } : {}),
          ...(actionIncludedNodeIds ? { includedNodeIds: actionIncludedNodeIds } : {}),
        });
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
        await client.runNode(nodeId, {
          cascade: decision.cascade !== false,
          ...(actionIncludedNodeIds ? { includedNodeIds: actionIncludedNodeIds } : {}),
        });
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
        const targetHasTreeIssues =
          targetNode?.waitingReason === 'issues' ||
          (targetNode?.treeViewSummary?.stats?.failed || 0) > 0 ||
          (targetNode?.treeViewSummary?.stats?.blocked || 0) > 0;
        if (targetHasTreeIssues && !hasUserGuidance) {
          const reason = `节点「${targetTitle}」存在失败或阻塞用例，已拦截自动跳过放行，请先修复重跑或由人工确认放行`;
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
        const isHandoffNode = targetNode?.waitingReason === 'supervisor';
        const isDedicatedHandoffSupervisor = Boolean(
          snapshot.run?.handoffNodeId && snapshot.run.handoffNodeId === nodeId
        );
        const completionSummary = String(decision.reason || diagnosis || '').trim();
        const completionOutput = String(decision.output || decision.reason || diagnosis || '').trim();
        const completionContext =
          decision.context && typeof decision.context === 'object' && !Array.isArray(decision.context)
            ? decision.context
            : undefined;
        const completionExternalUrl =
          typeof decision.externalUrl === 'string' && decision.externalUrl.trim()
            ? decision.externalUrl.trim()
            : undefined;
        await client.report({
          status: 'acting',
          incrementInterventions: !isHandoffNode,
          activeNodeId: nodeId,
          summary: isHandoffNode
            ? `完成节点「${targetTitle}」指令并继续下游`
            : `放行节点「${targetTitle}」并继续下游`,
          event: {
            kind: 'action',
            action: 'continue_node',
            nodeId,
            nodeTitle: targetTitle,
            summary: isHandoffNode
              ? `完成节点「${targetTitle}」指令并推进下游`
              : `推进节点「${targetTitle}」继续下游`,
            ...(isHandoffNode && completionSummary ? { detail: completionSummary } : {}),
          },
        });
        await client.continueNode(nodeId, {
          ...(actionIncludedNodeIds && !isDedicatedHandoffSupervisor
            ? { includedNodeIds: actionIncludedNodeIds }
            : {}),
          ...(isHandoffNode
            ? {
                ...(completionSummary ? { summary: completionSummary } : {}),
                ...(completionOutput ? { output: completionOutput } : {}),
                ...(completionContext ? { context: completionContext } : {}),
                ...(completionExternalUrl ? { externalUrl: completionExternalUrl } : {}),
              }
            : {}),
        });
        handoffStepCounts.delete(nodeId);
        if (isDedicatedHandoffSupervisor) {
          const doneReason = completionSummary || `节点「${targetTitle}」指令已执行完成并推进下游`;
          await client.report({
            status: 'completed',
            activeNodeId: null,
            summary: doneReason,
            event: {
              kind: 'complete',
              action: 'complete',
              nodeId,
              nodeTitle: targetTitle,
              summary: doneReason,
              ok: true,
            },
          });
          return 0;
        }
        const remainingHandoffs = pendingHandoffNodes.filter((n) => n.id !== nodeId);
        if (remainingHandoffs.length > 0) {
          const nextHandoff = remainingHandoffs[0];
          const nextTitle = findNodeTitle(snapshot, nextHandoff.id);
          pendingSyntheticTriggers.push({
            id: `synth-handoff-${Date.now()}`,
            kind: 'node:handoff',
            timestamp: new Date().toISOString(),
            nodeId: nextHandoff.id,
            nodeTitle: nextTitle,
            summary: `继续处理并行的待移交节点「${nextTitle}」`,
            detail: {
              waitingReason: 'supervisor',
              ...(nextHandoff.handoffInstruction
                ? { instruction: nextHandoff.handoffInstruction }
                : {}),
              ...(nextHandoff.cwd ? { cwd: nextHandoff.cwd } : {}),
            },
          });
        }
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
          await executeNextStep(client, snapshot, decision.nextStep, actionIncludedNodeIds);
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

      if (action === 'invoke_tool') {
        if (config.allowToolInvocation === false) {
          throw new Error('当前监工配置已禁用按需调用插件');
        }
        const toolId = String(decision.toolId || '').trim();
        if (!toolId) {
          throw new Error('invoke_tool 动作缺少插件 ID (toolId)');
        }
        const contextNodeId = decision.nodeId || activeHandoffNode?.id || '';
        const cwd = decision.cwd || findDefaultCwd(snapshot, contextNodeId);
        const params =
          decision.params && typeof decision.params === 'object' && !Array.isArray(decision.params)
            ? decision.params
            : {};
        const reason = String(decision.reason || diagnosis || '').trim();
        const globalAutoApprove = hasGlobalAutoApproveForTool(toolId, globalConfig);

        if (activeHandoffNode) {
          handoffStepCounts.set(
            activeHandoffNode.id,
            (handoffStepCounts.get(activeHandoffNode.id) || 0) + 1
          );
        }

        const invokeRes = await client.invokeTool({
          toolId,
          ...(contextNodeId ? { nodeId: contextNodeId } : {}),
          cwd,
          params,
          ...(reason ? { reason } : {}),
          ...(globalAutoApprove ? { autoApprove: true } : {}),
        });

        if (invokeRes?.status === 'approval_required') {
          // Server already transitioned supervisor to escalated with pendingToolApproval;
          // exit watch loop cleanly until user confirms or rejects in Web UI.
          return 0;
        }

        const toolRun = invokeRes?.toolRun;
        if (!toolRun?.id) {
          throw new Error(`调用插件「${toolId}」未返回有效执行记录`);
        }

        const waitOutcome = await waitForToolRunSettled(client, toolRun.id);
        if (waitOutcome.stopped) {
          return 0;
        }
        if (waitOutcome.interruptedTriggers.length > 0) {
          pendingSyntheticTriggers.push(...waitOutcome.interruptedTriggers);
          await client.report({
            status: 'watching',
            activeNodeId: null,
            summary: '收到新的人工指导，优先响应该指令',
          });
          continue;
        }

        const settled = waitOutcome.toolRun || toolRun;
        const st = settled.state || {};
        const ok = st.status === 'success' || st.status === 'ready';
        const outputTail = String(st.output || '').trim().slice(-2500);
        const toolName = settled.toolName || toolId;
        const resultSummary = ok
          ? `插件「${toolName}」执行成功`
          : `插件「${toolName}」执行失败 (exit=${st.exitCode ?? 1})${st.error ? `：${st.error}` : ''}`;
        const detailParts = [
          `cwd: ${cwd}`,
          ...(st.resolvedContext && Object.keys(st.resolvedContext).length > 0
            ? [`context: ${JSON.stringify(st.resolvedContext)}`]
            : []),
          ...(st.externalUrl ? [`url: ${st.externalUrl}`] : []),
          ...(outputTail ? [outputTail] : []),
        ];

        await client.report({
          status: ok ? 'acting' : 'watching',
          activeNodeId: null,
          summary: resultSummary,
          event: {
            kind: 'result',
            action: 'invoke_tool',
            toolId,
            toolName,
            toolRunId: settled.id,
            ...(st.externalUrl ? { externalUrl: st.externalUrl } : {}),
            summary: resultSummary,
            ...(detailParts.length > 0 ? { detail: detailParts.join('\n') } : {}),
            ok,
          },
        });

        if (ok && decision.nextStep) {
          await executeNextStep(client, snapshot, decision.nextStep, actionIncludedNodeIds);
          await client.report({
            status: 'watching',
            activeNodeId: decision.nextStep.nodeId || null,
            summary: `插件「${toolName}」已完成并触发后续动作`,
          });
        } else {
          pendingSyntheticTriggers.push({
            id: `synth-tool-${Date.now()}`,
            kind: 'tool_run:completed',
            timestamp: new Date().toISOString(),
            summary: ok
              ? `插件「${toolName}」(${toolId}) 已成功完成，请判断是否还有后续步骤或可以验收完成`
              : `插件「${toolName}」(${toolId}) 执行失败 (exit=${st.exitCode ?? 1})，请诊断处理`,
            detail: {
              toolId,
              toolName,
              toolRunId: settled.id,
              cwd,
              status: st.status || settled.status,
              ok,
              ...(st.exitCode !== undefined ? { exitCode: st.exitCode } : {}),
              ...(st.error ? { error: st.error } : {}),
              ...(st.externalUrl ? { externalUrl: st.externalUrl } : {}),
              ...(st.resolvedContext ? { resolvedContext: st.resolvedContext } : {}),
              ...(outputTail ? { outputTail } : {}),
            },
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
        const shellTargetNodeId = decision.nodeId || activeHandoffNode?.id || '';
        const isHandoffShell = Boolean(activeHandoffNode);
        if (activeHandoffNode) {
          handoffStepCounts.set(
            activeHandoffNode.id,
            (handoffStepCounts.get(activeHandoffNode.id) || 0) + 1
          );
        }
        const cwd = decision.cwd || findDefaultCwd(snapshot, shellTargetNodeId);
        await client.report({
          status: 'acting',
          incrementInterventions: !isHandoffShell,
          activeNodeId: shellTargetNodeId || null,
          summary: isHandoffShell ? '执行探查/辅助命令' : '执行环境修复命令',
          event: {
            kind: 'action',
            action: 'shell',
            ...(shellTargetNodeId ? { nodeId: shellTargetNodeId } : {}),
            summary: `${isHandoffShell ? '执行命令' : '执行轻量环境修复'}：${cmd.slice(0, 120)}`,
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
          await executeNextStep(client, snapshot, decision.nextStep, actionIncludedNodeIds);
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
              ? `环境修复/检查命令已完成，请继续推进流水线`
              : `环境修复/检查命令执行失败 (exit=${shellRes.exitCode ?? 1})，请重新诊断`,
            detail: {
              cwd,
              command: cmd,
              ok: shellRes.ok,
              exitCode: shellRes.exitCode,
              ...(outputSummary ? { outputTail: outputSummary } : {}),
            },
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

async function readStdinText() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf-8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

export async function main(argv) {
  const { subcommand, flags } = parseCliArgs(argv);
  if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    console.log(`supervisor-cli — Event-driven universal pipeline supervisor for tmind

Usage:
  supervisor-cli watch --server <url> --workflow <workflowId> --run <runId> [--ai-cmd <cmd>]
  supervisor-cli config read-form [--schema]
  supervisor-cli config write-form --stdin
  supervisor-cli config get
  supervisor-cli runbook list [--json]
  supervisor-cli runbook record --symptom <text> --solution <text> [--category <cat>] [--scope <global|workflowId>]
  supervisor-cli runbook prune [--id <R-01> | --all]
`);
    return 0;
  }

  if (subcommand === 'runbook') {
    const action = argv[1] || 'list';
    const runbookPath = getSupervisorRunbookPath();
    if (action === 'list') {
      const store = loadSupervisorRunbook(runbookPath);
      if (flags.json) {
        console.log(JSON.stringify({ path: runbookPath, ...store }, null, 2));
        return 0;
      }
      console.log(`监工自愈经验库（${store.items.length} 条 · ${runbookPath}）`);
      if (store.items.length === 0) {
        console.log('（暂无沉淀条目）');
        return 0;
      }
      for (const it of store.items) {
        console.log(
          `- [${it.id}] (${it.scope}/${it.category || 'env'}) ${it.symptom} → ${it.solution} (hits=${it.hits || 1})`
        );
      }
      return 0;
    }
    if (action === 'record') {
      const symptom = String(flags.symptom || flags.trigger || '').trim();
      const solution = String(flags.solution || flags.workaround || '').trim();
      if (!symptom || !solution) {
        console.error('runbook record 需要 --symptom <现象> 与 --solution <解法>');
        return 1;
      }
      const res = recordRunbookEntry(
        {
          symptom,
          solution,
          category: flags.category || 'env',
          scope: flags.scope || 'global',
        },
        { runbookPath }
      );
      console.log(JSON.stringify(res, null, 2));
      return res.ok ? 0 : 1;
    }
    if (action === 'prune' || action === 'remove') {
      const res = pruneRunbookEntries({
        id: flags.id || argv[2] || '',
        all: Boolean(flags.all),
        runbookPath,
      });
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    console.error(`Unknown runbook action: ${action}`);
    return 1;
  }

  if (subcommand === 'config') {
    const action = argv[1] || 'get';
    const configPath = getSupervisorConfigPath();
    const runbookPath = getSupervisorRunbookPath();
    if (action === 'read-form') {
      const includeSchema = Boolean(flags.schema);
      const form = readSupervisorConfigForm(configPath, includeSchema);
      const runbookTable = buildRunbookConfigTable({ runbookPath });
      form.values.runbookEntries = runbookTable.values;
      if (Array.isArray(form.tabs)) {
        const knowledgeTab = form.tabs.find((t) => t.id === 'knowledge');
        if (knowledgeTab && runbookTable.totalCount > 0) {
          knowledgeTab.badge = String(runbookTable.totalCount);
        }
      }
      if (Array.isArray(form.params)) {
        form.params.push(runbookTable.field);
      }
      console.log(JSON.stringify(form, null, 2));
      return 0;
    }
    if (action === 'write-form') {
      const rawText = flags.stdin ? await readStdinText() : typeof flags.json === 'string' ? flags.json : '';
      let parsed = {};
      if (rawText.trim()) {
        try {
          parsed = JSON.parse(rawText);
        } catch (err) {
          console.error(`Invalid JSON config payload: ${err instanceof Error ? err.message : String(err)}`);
          return 1;
        }
      }
      const saved = writeSupervisorConfigForm(parsed, configPath);
      const runbookUpdates =
        parsed && typeof parsed.runbookEntries === 'object' && parsed.runbookEntries !== null
          ? applyRunbookConfigTableEdits(parsed.runbookEntries, { runbookPath })
          : undefined;
      console.log(
        JSON.stringify(
          {
            ok: true,
            config: saved,
            ...(runbookUpdates ? { runbookUpdates } : {}),
          },
          null,
          2
        )
      );
      return 0;
    }
    if (action === 'get') {
      console.log(JSON.stringify(loadSupervisorGlobalConfig(configPath), null, 2));
      return 0;
    }
    console.error(`Unknown config action: ${action}`);
    return 1;
  }

  if (subcommand === 'watch') {
    const serverUrl = flags.server || process.env.TMIND_SERVER_URL;
    const workflowId = flags.workflow || process.env.TMIND_WORKFLOW_ID;
    const runId = flags.run || process.env.TMIND_RUN_ID;
    const supervisorId = flags.supervisor || process.env.TMIND_SUPERVISOR_ID || '';
    if (!serverUrl || !workflowId || !runId) {
      console.error('Missing required options: --server, --workflow, --run');
      return 1;
    }
    return runWatchLoop({
      serverUrl: String(serverUrl),
      workflowId: String(workflowId),
      runId: String(runId),
      ...(supervisorId ? { supervisorId: String(supervisorId) } : {}),
      aiCmd: typeof flags['ai-cmd'] === 'string' ? flags['ai-cmd'] : undefined,
      pollWaitMs: flags['poll-wait-ms'] ? Number.parseInt(String(flags['poll-wait-ms']), 10) : 25_000,
    });
  }

  console.error(`Unknown subcommand: ${subcommand}`);
  return 1;
}
