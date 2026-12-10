export function yamlString(value) {
  return JSON.stringify(String(value ?? ''));
}

export function parseViewport(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return null;
  }
  const match = raw.trim().match(/^(\d{2,5})\s*[xX*×,]\s*(\d{2,5})$/);
  if (!match) {
    return null;
  }
  const width = Number.parseInt(match[1], 10);
  const height = Number.parseInt(match[2], 10);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 100 || height < 100) {
    return null;
  }
  return { width, height };
}

function stripListPrefix(line) {
  return line
    .replace(/^[-*•]\s+/, '')
    .replace(/^\d+[.)、]\s*/, '')
    .trim();
}

export function parseNaturalSteps(stepsText = '', assertText = '') {
  const flow = [];

  const pushStepLine = (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const cleaned = stripListPrefix(trimmed);
    if (!cleaned) return;

    const assertMatch = cleaned.match(/^(?:aiAssert|assert|断言)\s*[:：]\s*(.+)$/i);
    if (assertMatch) {
      flow.push({ type: 'aiAssert', value: assertMatch[1].trim() });
      return;
    }

    const waitMatch = cleaned.match(/^(?:aiWaitFor|waitFor|wait|等待)\s*[:：]\s*(.+)$/i);
    if (waitMatch) {
      flow.push({ type: 'aiWaitFor', value: waitMatch[1].trim() });
      return;
    }

    const tapMatch = cleaned.match(/^(?:aiTap|tap|click|点击)\s*[:：]\s*(.+)$/i);
    if (tapMatch) {
      flow.push({ type: 'aiTap', value: tapMatch[1].trim() });
      return;
    }

    const queryMatch = cleaned.match(/^(?:aiQuery|query|提取)\s*[:：]\s*(.+)$/i);
    if (queryMatch) {
      flow.push({ type: 'aiQuery', value: queryMatch[1].trim() });
      return;
    }

    const sleepMatch = cleaned.match(/^(?:sleep|休眠)\s*[:：]\s*(\d+)(?:ms)?$/i);
    if (sleepMatch) {
      flow.push({ type: 'sleep', value: Number.parseInt(sleepMatch[1], 10) });
      return;
    }

    const aiMatch = cleaned.match(/^(?:aiAct|ai|执行|操作)\s*[:：]\s*(.+)$/i);
    if (aiMatch) {
      flow.push({ type: 'ai', value: aiMatch[1].trim() });
      return;
    }

    flow.push({ type: 'ai', value: cleaned });
  };

  if (typeof stepsText === 'string' && stepsText.trim()) {
    for (const line of stepsText.split(/\r?\n/)) {
      pushStepLine(line);
    }
  }

  if (typeof assertText === 'string' && assertText.trim()) {
    for (const line of assertText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const cleaned = stripListPrefix(trimmed).replace(/^(?:aiAssert|assert|断言)\s*[:：]\s*/i, '');
      if (cleaned) {
        flow.push({ type: 'aiAssert', value: cleaned });
      }
    }
  }

  return flow;
}

export function buildQuickYaml({
  platform = 'web',
  url = '',
  app = '',
  device = '',
  wdaHost = '',
  wdaPort = '',
  viewport = '',
  taskName = '',
  stepsText = '',
  assertText = '',
  structuredTasks = null,
  cache = true,
  cacheId = '',
}) {
  const normPlatform = String(platform || 'web').trim().toLowerCase();
  const tasks = [];

  if (Array.isArray(structuredTasks) && structuredTasks.length > 0 && !String(stepsText || '').trim()) {
    const extraAsserts = parseNaturalSteps('', assertText);
    for (const item of structuredTasks) {
      const flow = parseNaturalSteps(item.stepsText || '', item.assertText || '');
      if (flow.length === 0) continue;
      if (extraAsserts.length > 0) {
        flow.push(...extraAsserts);
      }
      tasks.push({
        name: String(item.name || '').trim() || 'E2E Task',
        flow,
      });
    }
  } else {
    const flow = parseNaturalSteps(stepsText, assertText);
    if (flow.length > 0) {
      const finalTaskName =
        (typeof taskName === 'string' && taskName.trim()) ||
        (normPlatform === 'web'
          ? `Web E2E (${url.trim()})`
          : app && String(app).trim()
            ? `${normPlatform.toUpperCase()} E2E (${app.trim()})`
            : `${normPlatform.toUpperCase()} E2E`);
      tasks.push({ name: finalTaskName, flow });
    }
  }

  if (tasks.length === 0) {
    throw new Error(
      '快速测试至少需要提供一条自然语言步骤或断言（请填写「测试步骤 / 视觉断言」，或确保上游父节点已运行并输出用例内容）'
    );
  }

  const lines = [];

  if (normPlatform === 'web') {
    if (!url || !String(url).trim()) {
      throw new Error('Web 快速测试必须填写目标页面 URL');
    }
    lines.push('web:');
    lines.push(`  url: ${yamlString(url.trim())}`);
    const vp = parseViewport(viewport);
    if (vp) {
      lines.push(`  viewportWidth: ${vp.width}`);
      lines.push(`  viewportHeight: ${vp.height}`);
    }
  } else if (normPlatform === 'android') {
    lines.push('android:');
    if (device && String(device).trim()) {
      lines.push(`  deviceId: ${yamlString(device.trim())}`);
    }
    if (app && String(app).trim()) {
      lines.push(`  launch: ${yamlString(app.trim())}`);
    }
    if (lines.length === 1) {
      lines[0] = 'android: {}';
    }
  } else if (normPlatform === 'ios') {
    lines.push('ios:');
    if (device && String(device).trim()) {
      lines.push(`  udid: ${yamlString(device.trim())}`);
    }
    if (app && String(app).trim()) {
      lines.push(`  launch: ${yamlString(app.trim())}`);
    }
    if (wdaHost && String(wdaHost).trim()) {
      lines.push(`  wdaHost: ${yamlString(wdaHost.trim())}`);
    }
    if (wdaPort && String(wdaPort).trim()) {
      const parsedPort = Number.parseInt(String(wdaPort).trim(), 10);
      if (Number.isFinite(parsedPort) && parsedPort > 0) {
        lines.push(`  wdaPort: ${parsedPort}`);
      }
    }
    if (lines.length === 1) {
      lines[0] = 'ios: {}';
    }
  } else {
    throw new Error(`不支持的平台: ${platform}（可选: web, android, ios）`);
  }

  if (cache || (cacheId && String(cacheId).trim())) {
    lines.push('');
    lines.push('agent:');
    if (cacheId && String(cacheId).trim()) {
      lines.push('  cache:');
      lines.push(`    id: ${yamlString(cacheId.trim())}`);
    } else {
      lines.push(`  cache: ${cache ? 'true' : 'false'}`);
    }
  }

  lines.push('');
  lines.push('tasks:');
  for (const task of tasks) {
    lines.push(`  - name: ${yamlString(task.name)}`);
    lines.push('    flow:');
    for (const step of task.flow) {
      if (step.type === 'sleep') {
        lines.push(`      - sleep: ${step.value}`);
      } else if (step.type === 'aiWaitFor') {
        lines.push(`      - aiWaitFor: ${yamlString(step.value)}`);
      } else if (step.type === 'aiAssert') {
        lines.push(`      - aiAssert: ${yamlString(step.value)}`);
      } else if (step.type === 'aiTap') {
        lines.push(`      - aiTap: ${yamlString(step.value)}`);
      } else if (step.type === 'aiQuery') {
        lines.push(`      - aiQuery: ${yamlString(step.value)}`);
      } else {
        lines.push(`      - ai: ${yamlString(step.value)}`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

export function extractYamlFromAiOutput(rawOutput) {
  if (typeof rawOutput !== 'string' || !rawOutput.trim()) {
    throw new Error('AI 未返回有效 YAML 内容');
  }
  const text = rawOutput.trim();
  const fenced = text.match(/```(?:ya?ml)?\s*\r?\n([\s\S]*?)```/i);
  const candidate = (fenced ? fenced[1] : text).trim();
  if (!candidate) {
    throw new Error('AI 返回的 YAML 代码块为空');
  }
  if (!/(?:^|\n)\s*(?:tasks|cases)\s*:/m.test(candidate)) {
    throw new Error('AI 生成的内容缺少 Midscene 顶层 tasks: 或 cases: 字段，无法执行');
  }
  return `${candidate}\n`;
}

export function slugifyName(raw, fallback = 'midscene-case') {
  const base = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/https?:\/\//g, '')
    .replace(/[^a-z0-9\u4e00-\u9fa5._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return base || fallback;
}
