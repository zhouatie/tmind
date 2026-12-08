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

const { extractOutputImages, tokenizeOutputUrls } = await loadModule('src/output-rich.ts');

test('extractOutputImages extracts markdown and plain image URLs with deduplication', () => {
  const sample = [
    'Android (9.6.42)',
    '  详情页: http://st.qa.igame.163.com/martinFront/package/detail?packageKey=abc',
    '  二维码: ![Android 9.6.42 release-20261207](https://d3.music.126.net/abc-qr.png)',
    '{',
    '  "qrUrl": "https://d3.music.126.net/abc-qr.png",',
    '  "otherImg": "https://cdn.example.com/chart.webp?v=2",',
    '  "downloadUrl": "https://d3.music.126.net/abc.apk"',
    '}',
  ].join('\n');

  const images = extractOutputImages(sample);
  assert.deepEqual(images, [
    {
      url: 'https://d3.music.126.net/abc-qr.png',
      label: 'Android 9.6.42 release-20261207',
    },
    {
      url: 'https://cdn.example.com/chart.webp?v=2',
    },
  ]);
});

test('extractOutputImages converts local tmind upload paths to preview URLs', () => {
  const sample = '![screen.png](/Users/demo/.tmind/uploads/img_1234abcd.png)';
  assert.deepEqual(extractOutputImages(sample), [
    {
      url: '/api/uploads/img_1234abcd.png',
      label: 'screen.png',
    },
  ]);
});

test('tokenizeOutputUrls splits HTTP(S) links cleanly from JSON and markdown punctuation', () => {
  const sample =
    'See "https://example.com/a?x=1&y=2", and (http://st.qa.igame.163.com/detail?id=9).';
  const tokens = tokenizeOutputUrls(sample);
  assert.deepEqual(tokens, [
    { type: 'text', value: 'See "' },
    { type: 'url', value: 'https://example.com/a?x=1&y=2' },
    { type: 'text', value: '", and (' },
    { type: 'url', value: 'http://st.qa.igame.163.com/detail?id=9' },
    { type: 'text', value: ').' },
  ]);
});
