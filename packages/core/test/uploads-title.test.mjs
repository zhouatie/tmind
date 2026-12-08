import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { computeNodeTitle, getUploadsDir } from '../dist/index.js';

test('getUploadsDir resolves under TMIND_HOME', () => {
  const prev = process.env.TMIND_HOME;
  try {
    process.env.TMIND_HOME = '/tmp/tmind-custom-home';
    assert.equal(getUploadsDir(), path.resolve('/tmp/tmind-custom-home', 'uploads'));
  } finally {
    if (prev === undefined) delete process.env.TMIND_HOME;
    else process.env.TMIND_HOME = prev;
  }
});

test('computeNodeTitle strips markdown image references and falls back cleanly for image-only prompts', () => {
  const manifest = {
    id: 'demo-prompt',
    name: '开发任务',
    category: 'AI',
    mode: 'oneshot',
    titleTemplate: '{{params.prompt}}',
    command: 'echo {{shell:params.prompt}}',
  };

  const withTextAndImg = computeNodeTitle(
    manifest,
    {
      prompt:
        '修复登录页按钮对齐\n\n![shot.png](/Users/me/.tmind/uploads/img_a1b2c3d4e5f6.png)',
    },
    {}
  );
  assert.equal(withTextAndImg, '修复登录页按钮对齐');

  const singleImgOnly = computeNodeTitle(
    manifest,
    {
      prompt: '![shot.png](/Users/me/.tmind/uploads/img_a1b2c3d4e5f6.png)',
    },
    {}
  );
  assert.equal(singleImgOnly, '图片');

  const multiImgOnly = computeNodeTitle(
    manifest,
    {
      prompt:
        '![a.png](/Users/me/.tmind/uploads/img_111111111111.png)\n![b.jpg](/Users/me/.tmind/uploads/img_222222222222.jpg)',
    },
    {}
  );
  assert.equal(multiImgOnly, '2 张图片');
});
