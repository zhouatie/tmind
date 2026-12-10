import fs from 'node:fs';
import path from 'node:path';

export function extractHumanError(stdout = '', stderr = '', fallback = '执行失败') {
  const combined = `${stderr || ''}\n${stdout || ''}`
    .replace(/\u001b\[[0-9;]*m/g, '')
    .trim();
  if (!combined) return fallback;

  const lines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => {
      if (!l) return false;
      if (/^at\s+/.test(l)) return false;
      if (/^file:\/\/\//.test(l)) return false;
      if (/^Node\.js v\d/.test(l)) return false;
      if (/^[╭╰│─═]+/.test(l)) return false;
      return true;
    });

  const priority = lines.find((l) =>
    /(?:AssertionError|Error:|Failed|failed|错误|失败|断言|timeout|Timeout|ECONNREFUSED|ADB)/i.test(l)
  );
  if (priority) {
    return priority.slice(0, 400);
  }
  return (lines[0] || fallback).slice(0, 400);
}

function extractInlineImageData(html, imageId) {
  if (!imageId) return null;
  const marker = `data-id="${imageId}"`;
  const idx = html.indexOf(marker);
  if (idx < 0) return null;
  const gt = html.indexOf('>', idx);
  if (gt < 0) return null;
  const end = html.indexOf('</script>', gt);
  if (end < 0) return null;
  const raw = html.slice(gt + 1, end).trim();
  const match = raw.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) return null;
  const ext = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase();
  const base64 = match[2].replace(/\s+/g, '');
  return { ext, buffer: Buffer.from(base64, 'base64') };
}

function findLastScreenshotRef(exec) {
  const tasks = Array.isArray(exec?.tasks) ? exec.tasks : [];
  for (let i = tasks.length - 1; i >= 0; i -= 1) {
    const rec = Array.isArray(tasks[i]?.recorder) ? tasks[i].recorder : [];
    for (let j = rec.length - 1; j >= 0; j -= 1) {
      const shot = rec[j]?.screenshot;
      if (shot && typeof shot === 'object') {
        return shot;
      }
      if (typeof shot === 'string' && shot.startsWith('data:image/')) {
        return { storage: 'dataUrl', dataUrl: shot };
      }
    }
  }
  return null;
}

function persistStepScreenshot(html, shotRef, screenshotsDir, fileStem, reportDir, fsImpl = fs) {
  if (!shotRef || !screenshotsDir) return '';
  try {
    if (shotRef.storage === 'inline' && shotRef.id) {
      const extracted = extractInlineImageData(html, shotRef.id);
      if (!extracted) return '';
      fsImpl.mkdirSync(screenshotsDir, { recursive: true });
      const outPath = path.join(screenshotsDir, `${fileStem}.${extracted.ext}`);
      fsImpl.writeFileSync(outPath, extracted.buffer);
      return outPath;
    }
    if (shotRef.storage === 'file' && typeof shotRef.path === 'string') {
      const candidate = path.isAbsolute(shotRef.path)
        ? shotRef.path
        : path.resolve(reportDir, shotRef.path);
      if (fsImpl.existsSync(candidate)) {
        return candidate;
      }
    }
    if (shotRef.storage === 'dataUrl' && typeof shotRef.dataUrl === 'string') {
      const m = shotRef.dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
      if (m) {
        const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
        fsImpl.mkdirSync(screenshotsDir, { recursive: true });
        const outPath = path.join(screenshotsDir, `${fileStem}.${ext}`);
        fsImpl.writeFileSync(outPath, Buffer.from(m[2], 'base64'));
        return outPath;
      }
    }
  } catch {
    // Ignore screenshot extraction errors
  }
  return '';
}

function summarizeExecution(exec) {
  const tasks = Array.isArray(exec?.tasks) ? exec.tasks : [];
  let durationMs = 0;
  let failed = false;
  let reason = '';
  let thought = '';

  for (const t of tasks) {
    if (typeof t?.timing?.cost === 'number' && Number.isFinite(t.timing.cost)) {
      durationMs += t.timing.cost;
    }
    if (typeof t?.thought === 'string' && t.thought.trim()) {
      thought = t.thought.trim();
    }
    if (t?.status === 'failed' || t?.error || t?.errorMessage) {
      failed = true;
      const errText = String(t.errorMessage || t.error || '').trim();
      if (errText) {
        reason = extractHumanError('', errText, errText);
      }
    }
    const isAssert =
      String(t?.subType || '').toLowerCase() === 'assert' ||
      String(exec?.name || '').startsWith('Assert');
    if (isAssert && t?.output === false) {
      failed = true;
      if (thought) {
        reason = thought;
      } else if (!reason) {
        reason = '视觉断言未通过';
      }
    }
  }

  return {
    name: String(exec?.name || '').trim(),
    durationMs,
    failed,
    reason: failed ? reason || thought || '步骤执行失败' : '',
    thought,
    shotRef: findLastScreenshotRef(exec),
  };
}

export function parseMidsceneHtmlReport(reportPath, { screenshotsDir = '', unitId = 'step', fsImpl = fs } = {}) {
  if (!reportPath || !fsImpl.existsSync(reportPath)) {
    return null;
  }
  try {
    const html = fsImpl.readFileSync(reportPath, 'utf-8');
    const idx = html.lastIndexOf('<script type="midscene_web_dump"');
    if (idx < 0) return null;
    const sub = html.slice(idx);
    const match = sub.match(/<script[^>]*>([\s\S]*?)<\/script>/);
    if (!match) return null;
    const dump = JSON.parse(match[1].trim());
    const executions = Array.isArray(dump?.executions) ? dump.executions : [];
    const reportDir = path.dirname(reportPath);

    // Filter out system launch/setup executions so step indices align with YAML flow items
    const stepExecs = executions.filter((exec) => {
      const name = String(exec?.name || '').trim();
      if (!name || name === 'Launch') return false;
      const tasks = Array.isArray(exec?.tasks) ? exec.tasks : [];
      if (
        tasks.length === 1 &&
        tasks[0]?.type === 'Action Space' &&
        tasks[0]?.subType === 'Launch'
      ) {
        return false;
      }
      return true;
    });

    const parsedSteps = stepExecs.map((exec, idxStep) => {
      const info = summarizeExecution(exec);
      const screenshotPath = persistStepScreenshot(
        html,
        info.shotRef,
        screenshotsDir,
        `${unitId}-step-${idxStep + 1}`,
        reportDir,
        fsImpl
      );
      return {
        name: info.name,
        durationMs: info.durationMs,
        status: info.failed ? 'failed' : 'passed',
        error: info.reason,
        note: !info.failed && info.thought ? info.thought : '',
        screenshotPath,
      };
    });

    return {
      groupName: String(dump?.groupName || '').trim(),
      steps: parsedSteps,
    };
  } catch {
    return null;
  }
}
