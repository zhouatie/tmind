import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, '..');
const req = createRequire(import.meta.url);
const vitePkgPath = req.resolve(path.join(webDir, 'node_modules/vite/package.json'));
const viteReq = createRequire(vitePkgPath);
const { build } = viteReq('esbuild');

async function loadModule(relPath) {
  const res = await build({
    entryPoints: [path.join(webDir, relPath)],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'neutral',
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

const {
  continueChecklistOnEnter,
  hasWorkflowMemo,
  insertChecklistItem,
  normalizeMemoText,
  parseMemoLines,
  toggleMemoChecklistLine,
} = await loadModule('src/workflow-memo.ts');

test('normalizeMemoText and hasWorkflowMemo treat whitespace-only text as empty', () => {
  assert.equal(normalizeMemoText(undefined), '');
  assert.equal(normalizeMemoText('   \r\n\t '), '');
  assert.equal(hasWorkflowMemo('  \n '), false);
  assert.equal(normalizeMemoText('a\r\nb'), 'a\nb');
  assert.equal(hasWorkflowMemo('说明'), true);
});

test('parseMemoLines parses checklists, nested indentation, plain text, and blank lines', () => {
  const input = [
    '发布前注意',
    '',
    '- [ ] 检查分支',
    '  - [X] 确认 CI 通过',
    '* [x] 通知 QA',
  ].join('\n');

  assert.deepEqual(parseMemoLines(input), [
    { kind: 'text', lineIndex: 0, content: '发布前注意' },
    { kind: 'text', lineIndex: 1, content: '' },
    { kind: 'checklist', lineIndex: 2, indent: '', checked: false, content: '检查分支' },
    { kind: 'checklist', lineIndex: 3, indent: '  ', checked: true, content: '确认 CI 通过' },
    { kind: 'checklist', lineIndex: 4, indent: '', checked: true, content: '通知 QA' },
  ]);
});

test('toggleMemoChecklistLine flips only the target checklist line', () => {
  const input = '说明\n- [ ] 第一项\n  * [x] 第二项';
  const toggled1 = toggleMemoChecklistLine(input, 1);
  assert.equal(toggled1, '说明\n- [x] 第一项\n  * [x] 第二项');

  const toggled2 = toggleMemoChecklistLine(toggled1, 2);
  assert.equal(toggled2, '说明\n- [x] 第一项\n  * [ ] 第二项');

  // Plain text line is unchanged
  assert.equal(toggleMemoChecklistLine(toggled2, 0), toggled2);
});

test('continueChecklistOnEnter continues checklist items and exits on empty item', () => {
  const text = '- [ ] 检查依赖';
  const continued = continueChecklistOnEnter(text, text.length, text.length);
  assert.deepEqual(continued, {
    value: '- [ ] 检查依赖\n- [ ] ',
    cursor: '- [ ] 检查依赖\n- [ ] '.length,
  });

  const emptyItem = '- [ ] 第一项\n- [ ] ';
  const exited = continueChecklistOnEnter(emptyItem, emptyItem.length, emptyItem.length);
  assert.deepEqual(exited, {
    value: '- [ ] 第一项\n',
    cursor: '- [ ] 第一项\n'.length,
  });

  // Non-checklist line returns null
  assert.equal(continueChecklistOnEnter('普通文本', 4, 4), null);
});

test('insertChecklistItem handles empty line, plain text line, and existing checklist line', () => {
  assert.deepEqual(insertChecklistItem('', 0, 0), {
    value: '- [ ] ',
    cursor: 6,
  });

  assert.deepEqual(insertChecklistItem('核对发布单', 5, 5), {
    value: '- [ ] 核对发布单',
    cursor: 11,
  });

  const existing = '- [ ] 第一项';
  assert.deepEqual(insertChecklistItem(existing, existing.length, existing.length), {
    value: '- [ ] 第一项\n- [ ] ',
    cursor: '- [ ] 第一项\n- [ ] '.length,
  });
});
