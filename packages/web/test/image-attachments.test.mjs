import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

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

const IMG_A = {
  id: 'img_112233445566.png',
  name: 'login-bug.png',
  path: '/Users/dev/.tmind/uploads/img_112233445566.png',
  url: '/api/uploads/img_112233445566.png',
};

const IMG_B = {
  id: 'img_aabbccddeeff.jpg',
  name: 'spec.jpg',
  path: '/Users/dev/.tmind/uploads/img_aabbccddeeff.jpg',
  url: '/api/uploads/img_aabbccddeeff.jpg',
};

test('composeTextWithImages and parseTextWithImages round-trip losslessly across edge cases', async () => {
  const mod = await loadModule('src/image-attachments.ts');

  const textCases = ['', '修复按钮', '修复按钮 ', 'line1\n', 'line1\n\n', 'line1\nline2'];
  for (const text of textCases) {
    const composed = mod.composeTextWithImages(text, [IMG_A, IMG_B]);
    const parsed = mod.parseTextWithImages(composed);
    assert.equal(parsed.text, text);
    assert.deepEqual(parsed.images, [IMG_A, IMG_B]);
  }

  // Without images, text is untouched
  assert.equal(mod.composeTextWithImages('plain text', []), 'plain text');
  assert.deepEqual(mod.parseTextWithImages('plain text'), { text: 'plain text', images: [] });

  // External markdown images (not tmind uploads) stay in text
  const externalMd = '参考图\n\n![ext](https://example.com/a.png)';
  assert.deepEqual(mod.parseTextWithImages(externalMd), { text: externalMd, images: [] });
});

test('insertTokenIntoTextWithImages inserts workflow input token before trailing images', async () => {
  const mod = await loadModule('src/image-attachments.ts');

  const imageOnly = mod.composeTextWithImages('', [IMG_A]);
  assert.equal(
    mod.insertTokenIntoTextWithImages(imageOnly, '{{inputs.prompt}}'),
    mod.composeTextWithImages('{{inputs.prompt}}', [IMG_A])
  );

  const withText = mod.composeTextWithImages('按截图修改', [IMG_A]);
  const inserted = mod.insertTokenIntoTextWithImages(withText, '{{inputs.extra}}');
  assert.equal(inserted, mod.composeTextWithImages('按截图修改 {{inputs.extra}}', [IMG_A]));
  // Duplicate insert is a no-op
  assert.equal(mod.insertTokenIntoTextWithImages(inserted, '{{inputs.extra}}'), inserted);
});

test('summarizeTextWithImages and formatParamValue hide raw upload paths cleanly', async () => {
  const attMod = await loadModule('src/image-attachments.ts');
  const wiMod = await loadModule('src/workflow-inputs.ts');

  const withText = attMod.composeTextWithImages('修复登录按钮', [IMG_A, IMG_B]);
  assert.equal(attMod.summarizeTextWithImages(withText), '修复登录按钮 · 2 张图片');
  assert.equal(wiMod.formatParamValue(withText), '修复登录按钮 · 2 张图片');

  const imageOnly = attMod.composeTextWithImages('', [IMG_A]);
  assert.equal(attMod.summarizeTextWithImages(imageOnly), '1 张图片');
  assert.equal(wiMod.formatParamValue(imageOnly), '1 张图片');
});

test('extractImageFilesFromDataTransfer extracts clipboard and drop image files while filtering non-images', async () => {
  const mod = await loadModule('src/image-attachments.ts');

  const pngFile = { name: 'paste.png', type: 'image/png' };
  const txtFile = { name: 'notes.txt', type: 'text/plain' };
  const extOnlyJpg = { name: 'photo.JPG', type: '' };

  const clipboardDt = {
    items: [
      { kind: 'string', getAsFile: () => null },
      { kind: 'file', getAsFile: () => txtFile },
      { kind: 'file', getAsFile: () => pngFile },
    ],
    files: [],
  };
  assert.deepEqual(mod.extractImageFilesFromDataTransfer(clipboardDt), [pngFile]);

  const dropDt = {
    items: [],
    files: [txtFile, extOnlyJpg],
  };
  assert.deepEqual(mod.extractImageFilesFromDataTransfer(dropDt), [extOnlyJpg]);
});
