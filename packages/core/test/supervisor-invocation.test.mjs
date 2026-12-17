import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hasExplicitAutoApprovePrompt,
  isSupervisorToolAutoApproved,
  normalizeSupervisorConfig,
  resolveToolSupervisorInvocation,
  validateToolManifest,
} from '../dist/index.js';

test('resolveToolSupervisorInvocation derives safe defaults and honors explicit manifest policy', () => {
  assert.equal(resolveToolSupervisorInvocation({ mode: 'config' }), 'disabled');
  assert.equal(resolveToolSupervisorInvocation({ mode: 'supervisor' }), 'disabled');
  assert.equal(resolveToolSupervisorInvocation({ mode: 'daemon' }), 'disabled');
  assert.equal(resolveToolSupervisorInvocation({ mode: 'oneshot' }), 'auto');
  assert.equal(
    resolveToolSupervisorInvocation({ mode: 'oneshot', allowSupervisorContinue: false }),
    'confirm'
  );
  assert.equal(
    resolveToolSupervisorInvocation({
      mode: 'oneshot',
      allowSupervisorContinue: false,
      supervisorInvocation: 'auto',
    }),
    'auto'
  );
  assert.equal(
    resolveToolSupervisorInvocation({
      mode: 'oneshot',
      supervisorInvocation: 'disabled',
    }),
    'disabled'
  );

  const valid = validateToolManifest({
    id: 'git-push-test',
    name: 'Push Test',
    category: 'Git',
    mode: 'oneshot',
    command: 'echo ok',
    supervisorInvocation: 'confirm',
  });
  assert.equal(valid.supervisorInvocation, 'confirm');

  assert.throws(() =>
    validateToolManifest({
      id: 'bad-policy',
      name: 'Bad Policy',
      category: 'Git',
      mode: 'oneshot',
      command: 'echo ok',
      supervisorInvocation: 'always',
    })
  );
});

test('hasExplicitAutoApprovePrompt and isSupervisorToolAutoApproved respect config, scoped prompts, and negations', () => {
  // Default: confirm-gated tools are NOT auto-approved
  assert.equal(isSupervisorToolAutoApproved('git-push', { enabled: true }), false);
  assert.equal(
    hasExplicitAutoApprovePrompt('git-push', ['测试通过后自动提交并推送改动']),
    false
  );

  // Structured config overrides
  assert.equal(
    isSupervisorToolAutoApproved('git-push', { enabled: true, autoApproveTools: true }),
    true
  );
  assert.equal(
    isSupervisorToolAutoApproved(
      'git-push',
      { enabled: true, autoApproveTools: false, systemPrompt: '允许高风险插件免确认自动执行' },
      { globalAutoApprove: true }
    ),
    false
  );
  assert.equal(
    isSupervisorToolAutoApproved('git-push', {
      enabled: true,
      autoApproveToolIds: ['git-push'],
    }),
    true
  );
  assert.equal(
    isSupervisorToolAutoApproved('git-merge', {
      enabled: true,
      autoApproveToolIds: ['git-push'],
    }),
    false
  );

  // Global flag fallback when workflow did not explicitly disable
  assert.equal(
    isSupervisorToolAutoApproved('git-push', { enabled: true }, { globalAutoApprove: true }),
    true
  );

  // Explicit user-authored prompt directives (generic & tool-scoped)
  assert.equal(
    hasExplicitAutoApprovePrompt('git-push', ['允许高风险插件免确认自动执行']),
    true
  );
  assert.equal(
    hasExplicitAutoApprovePrompt('git-push', ['允许免确认自动执行 git-push']),
    true
  );
  assert.equal(
    hasExplicitAutoApprovePrompt('git-merge', ['允许免确认自动执行 git-push']),
    false
  );
  assert.equal(hasExplicitAutoApprovePrompt('git-push', ['@auto-approve git-push']), true);
  assert.equal(hasExplicitAutoApprovePrompt('git-merge', ['@auto-approve git-push']), false);
  assert.equal(hasExplicitAutoApprovePrompt('git-merge', ['@auto-approve all']), true);

  // Negations must NEVER auto-approve
  assert.equal(
    hasExplicitAutoApprovePrompt('git-push', ['禁止免确认自动执行 git-push']),
    false
  );
  assert.equal(
    hasExplicitAutoApprovePrompt('git-push', ['不要免确认自动执行任何高风险插件']),
    false
  );
});

test('normalizeSupervisorConfig preserves systemPrompt, allowToolInvocation, and autoApprove fields', () => {
  const cfg = normalizeSupervisorConfig({
    enabled: true,
    goal: '提交并推送',
    systemPrompt: '  子仓库在 backend/ 下  ',
    allowToolInvocation: true,
    autoApproveTools: true,
    autoApproveToolIds: ['git-push', 'git-push', ' git-merge '],
  });
  assert.equal(cfg.systemPrompt, '子仓库在 backend/ 下');
  assert.equal(cfg.allowToolInvocation, true);
  assert.equal(cfg.autoApproveTools, true);
  assert.deepEqual(cfg.autoApproveToolIds, ['git-push', 'git-merge']);
});
