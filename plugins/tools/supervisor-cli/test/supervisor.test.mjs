import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDecisionPrompt,
  buildSupervisorThreadTitle,
  computeFailureFingerprint,
  extractJsonObject,
  isDangerousShellCommand,
  isPipelineHealthyAndDone,
  parseAgentEnvelope,
  parseCliArgs,
  parseDecision,
  parseMarkdownDecision,
} from '../src/core.mjs';

test('isDangerousShellCommand blocks destructive commands and allows lightweight repairs', () => {
  assert.ok(isDangerousShellCommand('rm -rf /'));
  assert.ok(isDangerousShellCommand('rm -rf ~'));
  assert.ok(isDangerousShellCommand('git push origin main --force'));
  assert.ok(isDangerousShellCommand('dd if=/dev/zero of=/dev/disk0'));
  assert.equal(isDangerousShellCommand('rm -f .git/index.lock'), null);
  assert.equal(isDangerousShellCommand('lsof -ti:3000 | xargs kill -9'), null);
  assert.equal(isDangerousShellCommand('pnpm install'), null);
});

test('extractJsonObject parses raw JSON, agent-cli envelope, and markdown fences', () => {
  assert.deepEqual(extractJsonObject('{"diagnosis":"ok","action":"complete"}'), {
    diagnosis: 'ok',
    action: 'complete',
  });

  assert.deepEqual(
    extractJsonObject(
      JSON.stringify({
        ok: true,
        reply: '```json\n{"diagnosis":"test failed","action":"follow_up","nodeId":"n1"}\n```',
      })
    ),
    {
      diagnosis: 'test failed',
      action: 'follow_up',
      nodeId: 'n1',
    }
  );
});

test('isPipelineHealthyAndDone detects treeView failures even when node exited with success', () => {
  assert.equal(
    isPipelineHealthyAndDone({
      nodes: [
        { id: 'root', kind: 'root', status: 'success' },
        {
          id: 'n1',
          kind: 'tool',
          status: 'success',
          treeViewSummary: { stats: { passed: 2, failed: 0, blocked: 0 } },
        },
      ],
    }),
    true
  );

  assert.equal(
    isPipelineHealthyAndDone({
      nodes: [
        { id: 'root', kind: 'root', status: 'success' },
        {
          id: 'n1',
          kind: 'tool',
          status: 'success',
          treeViewSummary: { stats: { passed: 1, failed: 1, blocked: 0 } },
        },
      ],
    }),
    false
  );
});

test('computeFailureFingerprint stabilizes timestamps and differentiates errors', () => {
  const fp1 = computeFailureFingerprint({
    nodes: [
      {
        id: 't1',
        kind: 'tool',
        status: 'failed',
        exitCode: 1,
        outputTail: '2026-12-13T10:00:00Z Error: login timeout in 1200ms',
      },
    ],
  });
  const fp2 = computeFailureFingerprint({
    nodes: [
      {
        id: 't1',
        kind: 'tool',
        status: 'failed',
        exitCode: 1,
        outputTail: '2026-12-13T10:05:12Z Error: login timeout in 1540ms',
      },
    ],
  });
  const fp3 = computeFailureFingerprint({
    nodes: [
      {
        id: 't1',
        kind: 'tool',
        status: 'failed',
        exitCode: 1,
        outputTail: '2026-12-13T10:05:12Z Error: checkout 500',
      },
    ],
  });
  assert.ok(fp1);
  assert.equal(fp1, fp2);
  assert.notEqual(fp1, fp3);
});

test('parseCliArgs parses watch flags cleanly', () => {
  const parsed = parseCliArgs([
    'watch',
    '--server',
    'http://127.0.0.1:3456',
    '--workflow=wf_1',
    '--run',
    'run_1',
  ]);
  assert.equal(parsed.subcommand, 'watch');
  assert.equal(parsed.flags.server, 'http://127.0.0.1:3456');
  assert.equal(parsed.flags.workflow, 'wf_1');
  assert.equal(parsed.flags.run, 'run_1');
});

test('parseDecision parses readable Chinese Markdown decisions without raw JSON', () => {
  const waitReply = `### 诊断
下游构建与测试节点 \`n_06fc55ba\` 当前正在正常执行中，暂缓介入。

### 决策
- **动作**：\`wait\`（等待观察）
- **目标节点**：\`n_06fc55ba\`（构建与测试）
- **等待秒数**：30 秒`;

  assert.deepEqual(parseDecision(waitReply), {
    diagnosis: '下游构建与测试节点 `n_06fc55ba` 当前正在正常执行中，暂缓介入。',
    action: 'wait',
    nodeId: 'n_06fc55ba',
    waitSeconds: 30,
  });

  const followUpReply = `### 诊断
自动化测试节点「登录流程」失败，接口返回 500，需要回流到开发会话修复后重测。

### 决策
- 动作：follow_up
- 目标节点：n_dev
- 等待完成：true
- 完成后继续下游：false
- 后续动作：run_node
- 后续节点：n_test
- 后续级联：true

### 发送指令
请修复登录接口 500 报错：

**原因**：token 校验空指针
- 失败用例：登录流程
- 请修复并确保单测通过`;

  const parsedFollowUp = parseDecision(followUpReply);
  assert.equal(parsedFollowUp.action, 'follow_up');
  assert.equal(parsedFollowUp.nodeId, 'n_dev');
  assert.equal(parsedFollowUp.waitForCompletion, true);
  assert.equal(parsedFollowUp.continueOnSuccess, false);
  assert.deepEqual(parsedFollowUp.nextStep, {
    action: 'run_node',
    nodeId: 'n_test',
    cascade: true,
  });
  assert.match(parsedFollowUp.message, /\*\*原因\*\*：token 校验空指针/);
  assert.match(parsedFollowUp.message, /失败用例：登录流程/);

  const shellReply = `### 诊断
端口 3000 被残留进程占用。

### 决策
- 动作：shell
- 目标节点：n_srv
- 工作目录：/tmp/demo
- 后续步骤：run_node -> n_srv（级联下游：true）

### 执行命令
\`\`\`bash
lsof -ti:3000 | xargs kill -9
\`\`\``;

  assert.deepEqual(parseMarkdownDecision(shellReply), {
    diagnosis: '端口 3000 被残留进程占用。',
    action: 'shell',
    nodeId: 'n_srv',
    cwd: '/tmp/demo',
    command: 'lsof -ti:3000 | xargs kill -9',
    nextStep: {
      action: 'run_node',
      nodeId: 'n_srv',
      cascade: true,
    },
  });

  const treeReply = `### 诊断
仅两个用例失败，定向重跑。

### 决策
- 动作：tree_select_and_run
- 目标节点：n_e2e
- 选中用例：\`c_login\`, \`c_pay\`
- 级联下游：否`;

  assert.deepEqual(parseDecision(treeReply), {
    diagnosis: '仅两个用例失败，定向重跑。',
    action: 'tree_select_and_run',
    nodeId: 'n_e2e',
    selectedTreeNodeIds: ['c_login', 'c_pay'],
    cascade: false,
  });
});

test('parseAgentEnvelope and parseDecision unwrap agent-cli --json envelope with Markdown reply', () => {
  const envelopeRaw = JSON.stringify({
    ok: true,
    exitCode: 0,
    backend: 't3',
    threadId: 'thr_pipeline_42',
    threadLink: 'https://t3.local/threads/thr_pipeline_42',
    reply: `### 诊断
所有节点已成功完成。

### 决策
- 动作：complete

### 结论
目标达成，全部用例通过。`,
  });

  const env = parseAgentEnvelope(envelopeRaw);
  assert.equal(env.isEnvelope, true);
  assert.equal(env.threadId, 'thr_pipeline_42');
  assert.equal(env.threadLink, 'https://t3.local/threads/thr_pipeline_42');

  assert.deepEqual(parseDecision(envelopeRaw), {
    diagnosis: '所有节点已成功完成。',
    action: 'complete',
    reason: '目标达成，全部用例通过。',
  });
});

test('buildSupervisorThreadTitle and buildDecisionPrompt produce readable titles and concise follow-ups', () => {
  const snapshot = {
    workflow: { id: 'wf_1', name: 'tmind 优化' },
    run: { id: 'run_1', name: 'Run #3', status: 'running', supervisor: { interventions: 1 } },
    nodes: [{ id: 'n1', parentId: 'root', kind: 'tool', title: '构建', toolId: 'shell', status: 'failed' }],
  };
  assert.equal(buildSupervisorThreadTitle(snapshot), '监工 · tmind 优化 · Run #3');

  const initial = buildDecisionPrompt({
    snapshot,
    triggers: [{ kind: 'node:failed', nodeId: 'n1', summary: '构建失败' }],
    logsByNode: {},
    history: [],
    config: { goal: '', maxInterventions: 10, maxNodeRetries: 3, allowShell: true },
    isFollowUp: false,
    turnNumber: 1,
  });
  assert.match(initial, /不要输出裸 JSON/);
  assert.match(initial, /### 诊断/);

  const followUp = buildDecisionPrompt({
    snapshot,
    triggers: [{ kind: 'node:failed', nodeId: 'n1', summary: '构建失败' }],
    logsByNode: {},
    history: [],
    config: { goal: '', maxInterventions: 10, maxNodeRetries: 3, allowShell: true },
    isFollowUp: true,
    turnNumber: 2,
  });
  assert.match(followUp, /第 2 次巡检/);
  assert.doesNotMatch(followUp, /## 决策准则/);
});
